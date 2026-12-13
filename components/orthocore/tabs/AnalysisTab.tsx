"use client";

import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Camera,
  ClipboardEdit,
  Crosshair,
  FileBox,
  Save,
  Scan,
  Table,
} from 'lucide-react';
import {
  AnalysisMetric,
  DentitionStage,
  Language,
  MeasurementAnalysis,
  PatientCase,
  RecordStage,
  UserRole,
} from "@/lib/orthocore/types";
import { tr } from "@/lib/orthocore/translations";
import type { OrthoPermissionKey } from "@/lib/orthocore/orthoPermissions";
import { getAnalysisApprovalBadgeLabel, getAnalysisApprovalStatus } from "@/lib/orthocore/approvalGovernance";
import {
  CLINICAL_ANALYSIS_REFERENCES,
  EDUCATIONAL_EXAMPLE_MIXED_INPUTS,
  EDUCATIONAL_EXAMPLE_PERMANENT_CAST,
  EDUCATIONAL_EXAMPLE_SPACE_AVAILABLE,
  EDUCATIONAL_EXAMPLE_TOOTH_WIDTHS,
  MixedDentitionInputs,
  MoyersConfidence,
  ORTHO_FORMULA_VERSION,
  reportableCephMetrics, computeBoltonAndSpace,
  computeMixedDentitionSuite,
  computePermanentModelSuite,
} from "@/lib/orthocore/orthoMath";
import { CephTracingStudio } from '../CephTracingStudio';
import { PhotoAnalysisStudio } from '../PhotoAnalysisStudio';
import { Model3DViewer, ScannerMeasurementItem } from '../Model3DViewer';
import { CbctStudio } from '../CbctStudio';

interface AnalysisTabProps {
  patient: PatientCase;
  lang: Language;
  role: UserRole;
  actorName: string;
  actorUserId?: string;
  orthoPerms?: Partial<Record<OrthoPermissionKey, boolean>>;
  onChange: (next: PatientCase, timelineMsg?: { ar: string; en: string }) => void;
}

type AnalysisSubMode = 'ceph' | 'photo' | 'manual' | 'scanner' | 'cbct' | 'compare';

type ManualCephDomain = 'sagittal' | 'vertical' | 'dental_u' | 'dental_l' | 'soft';

interface ManualCephField {
  key: string;
  domain: ManualCephDomain;
  labelAr: string;
  labelEn: string;
  unit: 'deg' | 'mm';
  normRange: string;
  minNorm: number;
  maxNorm: number;
  scaleMin: number;
  scaleMax: number;
  highInterp: string;
  lowInterp: string;
}

const MANUAL_CEPH_FIELDS: ManualCephField[] = [
  { key: 'SNA', domain: 'sagittal', labelAr: 'زاوية SNA (وضع الفك العلوي)', labelEn: 'SNA Angle', unit: 'deg', normRange: '82° ± 2°', minNorm: 80, maxNorm: 84, scaleMin: 70, scaleMax: 94, highInterp: 'تقدم فك علوي', lowInterp: 'تراجع فك علوي' },
  { key: 'SNB', domain: 'sagittal', labelAr: 'زاوية SNB (وضع الفك السفلي)', labelEn: 'SNB Angle', unit: 'deg', normRange: '80° ± 2°', minNorm: 78, maxNorm: 82, scaleMin: 68, scaleMax: 92, highInterp: 'تقدم فك سفلي', lowInterp: 'تراجع فك سفلي' },
  { key: 'ANB', domain: 'sagittal', labelAr: 'زاوية ANB (العلاقة الهيكلية)', labelEn: 'ANB Angle', unit: 'deg', normRange: '2° ± 2°', minNorm: 0, maxNorm: 4, scaleMin: -6, scaleMax: 10, highInterp: 'صنف هيكلي ثانٍ (Class II)', lowInterp: 'صنف هيكلي ثالث (Class III)' },
  { key: 'WITS_MM', domain: 'sagittal', labelAr: 'تقييم ويتس (Wits AO-BO)', labelEn: 'Wits Appraisal', unit: 'mm', normRange: '0 ± 2 mm', minNorm: -2, maxNorm: 2, scaleMin: -8, scaleMax: 10, highInterp: 'علاقة Class II', lowInterp: 'علاقة Class III' },
  { key: 'FMA', domain: 'vertical', labelAr: 'زاوية FMA (فرانكفورت - الفك السفلي)', labelEn: 'FMA Angle', unit: 'deg', normRange: '25° ± 3°', minNorm: 22, maxNorm: 28, scaleMin: 12, scaleMax: 42, highInterp: 'نمو عمودي زائد', lowInterp: 'نمو أفقي' },
  { key: 'SN_GOGN', domain: 'vertical', labelAr: 'زاوية SN-GoGn', labelEn: 'SN-GoGn Angle', unit: 'deg', normRange: '32° ± 4°', minNorm: 28, maxNorm: 36, scaleMin: 18, scaleMax: 48, highInterp: 'زاوية فكية عالية', lowInterp: 'زاوية فكية منخفضة' },
  { key: 'U1_SN', domain: 'dental_u', labelAr: 'ميل القواطع العلوية U1-SN', labelEn: 'U1 to SN', unit: 'deg', normRange: '104° ± 4°', minNorm: 100, maxNorm: 108, scaleMin: 85, scaleMax: 125, highInterp: 'بروز أمامي للعلوي', lowInterp: 'انكفاء للعلوي' },
  { key: 'U1_NA_DEG', domain: 'dental_u', labelAr: 'زاوية U1-NA', labelEn: 'U1 to NA (deg)', unit: 'deg', normRange: '22° ± 4°', minNorm: 18, maxNorm: 26, scaleMin: 6, scaleMax: 40, highInterp: 'بروز محوري علوي', lowInterp: 'انكفاء علوي' },
  { key: 'U1_NA_MM', domain: 'dental_u', labelAr: 'بروز U1-NA (مم)', labelEn: 'U1 to NA (mm)', unit: 'mm', normRange: '4 mm ± 2', minNorm: 2, maxNorm: 6, scaleMin: -2, scaleMax: 12, highInterp: 'تقدم بدني علوي', lowInterp: 'تراجع بدني علوي' },
  { key: 'IMPA', domain: 'dental_l', labelAr: 'ميل القواطع السفلية IMPA', labelEn: 'IMPA Angle', unit: 'deg', normRange: '90° ± 5°', minNorm: 85, maxNorm: 95, scaleMin: 75, scaleMax: 112, highInterp: 'بروز القواطع السفلية', lowInterp: 'انكفاء السفلية' },
  { key: 'L1_NB_DEG', domain: 'dental_l', labelAr: 'زاوية L1-NB', labelEn: 'L1 to NB (deg)', unit: 'deg', normRange: '25° ± 4°', minNorm: 21, maxNorm: 29, scaleMin: 10, scaleMax: 42, highInterp: 'بروز سفلي', lowInterp: 'انكفاء سفلي' },
  { key: 'L1_NB_MM', domain: 'dental_l', labelAr: 'بروز L1-NB (مم)', labelEn: 'L1 to NB (mm)', unit: 'mm', normRange: '4 mm ± 2', minNorm: 2, maxNorm: 6, scaleMin: -2, scaleMax: 12, highInterp: 'تقدم بدني سفلي', lowInterp: 'تراجع بدني سفلي' },
  { key: 'INTERINCISAL', domain: 'dental_l', labelAr: 'الزاوية بين القواطع', labelEn: 'Interincisal Angle', unit: 'deg', normRange: '130° ± 5°', minNorm: 125, maxNorm: 135, scaleMin: 105, scaleMax: 155, highInterp: 'انكفاء القواطع', lowInterp: 'بروز ثنائي القواطع' },
  { key: 'NASOLABIAL', domain: 'soft', labelAr: 'الزاوية الأنفية الشفوية', labelEn: 'Nasolabial Angle', unit: 'deg', normRange: '95° – 110°', minNorm: 95, maxNorm: 110, scaleMin: 70, scaleMax: 135, highInterp: 'منفرجة', lowInterp: 'حادة' },
  { key: 'LS_ELINE', domain: 'soft', labelAr: 'الشفة العليا لخط E', labelEn: 'Upper Lip to E-Line', unit: 'mm', normRange: '-4 mm ± 2', minNorm: -6, maxNorm: -2, scaleMin: -10, scaleMax: 6, highInterp: 'بروز الشفة العليا', lowInterp: 'تراجع الشفة العليا' },
  { key: 'LI_ELINE', domain: 'soft', labelAr: 'الشفة السفلى لخط E', labelEn: 'Lower Lip to E-Line', unit: 'mm', normRange: '-2 mm ± 2', minNorm: -4, maxNorm: 0, scaleMin: -8, scaleMax: 8, highInterp: 'بروز الشفة السفلى', lowInterp: 'تراجع الشفة السفلى' },
];

const MANUAL_CEPH_DOMAIN_GROUPS: Array<{ id: ManualCephDomain; code: string; ar: string; en: string }> = [
  { id: 'sagittal', code: '01', ar: 'العلاقة الهيكلية السهمية (Sagittal Skeletal)', en: '01. Sagittal Skeletal Relationship' },
  { id: 'vertical', code: '02', ar: 'نمط النمو العمودي (Vertical Pattern)', en: '02. Vertical Growth Pattern' },
  { id: 'dental_u', code: '03', ar: 'القواطع العلوية (Maxillary Dentition)', en: '03. Maxillary Dentition' },
  { id: 'dental_l', code: '04', ar: 'القواطع السفلية والعلاقة بين القواطع', en: '04. Mandibular & Interincisal' },
  { id: 'soft', code: '05', ar: 'تحليل الأنسجة الرخوة والشفاه (Soft Tissue)', en: '05. Soft Tissue Profile' },
];

type ManualCastFormState = {
  intercanineU: string;
  intercanineL: string;
  interpremolarU: string;
  premolarDiameterPmdU: string;
  intermolarU: string;
  intermolarL: string;
  anteriorArchLenU: string;
  premolarBasalWidthU: string;
  curveOfSpee: string;
  overjet: string;
  overbite: string;
  little1: string;
  little2: string;
  little3: string;
  little4: string;
  little5: string;
  fl42: string;
  fl41: string;
  fl31: string;
  fl32: string;
};

function parsePositiveNum(val: string | number | null | undefined): number | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseNonNegativeNum(val: string | number | null | undefined): number | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function inferInitialDentitionStage(patient: PatientCase): DentitionStage {
  const examStageVal = (patient.clinicalExam?.intraoral?.dentitionStage?.value || '').toLowerCase();
  if (examStageVal.includes('لبن') || examStageVal.includes('مؤقت') || examStageVal.includes('primary') || examStageVal.includes('deciduous')) {
    return 'primary';
  }
  if (examStageVal.includes('مختلط') || examStageVal.includes('mixed')) {
    return 'mixed';
  }
  const hasMixed = patient.analyses.some((a) => a.analysisType === 'mixed_dentition' && !a.isExamplePreview);
  const hasBolton = patient.analyses.some((a) => a.analysisType === 'cast_bolton' && !a.isExamplePreview);
  if (hasMixed && !hasBolton) return 'mixed';
  return 'permanent';
}

function hydrateCastStateFromPatient(patient: PatientCase): {
  toothWidths: Record<string, number>;
  spaceUStr: string;
  spaceLStr: string;
  manualCast: ManualCastFormState;
} {
  const existingBolton = patient.analyses.find((a) => a.analysisType === 'cast_bolton' && !a.isExamplePreview);
  const tw: Record<string, number> = {};
  if (existingBolton?.toothWidths) {
    for (const [k, v] of Object.entries(existingBolton.toothWidths)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        tw[k] = v;
      }
    }
  }
  const getSavedMetricStr = (key: string) => {
    const m = existingBolton?.metrics.find((x) => x.key === key);
    return m && m.value !== null && m.value !== undefined && Number.isFinite(m.value) ? String(m.value) : '';
  };
  return {
    toothWidths: tw,
    spaceUStr:
      existingBolton?.spaceAvailableUpper !== undefined &&
      existingBolton?.spaceAvailableUpper !== null &&
      existingBolton.spaceAvailableUpper > 0
        ? String(existingBolton.spaceAvailableUpper)
        : '',
    spaceLStr:
      existingBolton?.spaceAvailableLower !== undefined &&
      existingBolton?.spaceAvailableLower !== null &&
      existingBolton.spaceAvailableLower > 0
        ? String(existingBolton.spaceAvailableLower)
        : '',
    manualCast: {
      intercanineU: getSavedMetricStr('CAST_ICW_U'),
      intercanineL: getSavedMetricStr('CAST_ICW_L'),
      interpremolarU: getSavedMetricStr('CAST_IPW_U'),
      premolarDiameterPmdU: getSavedMetricStr('ASHLEY_PMD'),
      intermolarU: getSavedMetricStr('CAST_IMW_U'),
      intermolarL: getSavedMetricStr('CAST_IMW_L'),
      anteriorArchLenU: getSavedMetricStr('KORKHAUS_LU'),
      premolarBasalWidthU: getSavedMetricStr('ASHLEY_PMBAW'),
      curveOfSpee: getSavedMetricStr('CAST_SPEE'),
      overjet: getSavedMetricStr('CAST_OJ'),
      overbite: getSavedMetricStr('CAST_OB'),
      little1: '',
      little2: '',
      little3: '',
      little4: '',
      little5: '',
      fl42: '',
      fl41: '',
      fl31: '',
      fl32: '',
    },
  };
}

function hydrateMixedStateFromPatient(patient: PatientCase): MixedDentitionInputs {
  const existingMixed = patient.analyses.find((a) => a.analysisType === 'mixed_dentition' && !a.isExamplePreview);
  const saved = existingMixed?.mixedDentitionData;
  const optNum = (k: string): number | null => {
    const v = saved?.[k];
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  };
  return {
    sex: saved?.sex === 'male' || saved?.sex === 'female' ? saved.sex : patient.gender,
    moyersConfidence: ([50, 75, 85, 95].includes(Number(saved?.moyersConfidence))
      ? Number(saved?.moyersConfidence)
      : 75) as MoyersConfidence,
    spaceMode: saved?.spaceMode === 'arch_perimeter' ? 'arch_perimeter' : 'quadrant',
    archPerimeterU: optNum('archPerimeterU'),
    archPerimeterL: optNum('archPerimeterL'),
    canineSource: saved?.canineSource === 'predicted' ? 'predicted' : 'radiographic',
    w12: optNum('w12'),
    w11: optNum('w11'),
    w21: optNum('w21'),
    w22: optNum('w22'),
    w42: optNum('w42'),
    w41: optNum('w41'),
    w31: optNum('w31'),
    w32: optNum('w32'),
    primaryUpperIncisorsSum: optNum('primaryUpperIncisorsSum'),
    primaryLowerIncisorsSum: optNum('primaryLowerIncisorsSum'),
    spaceUR: optNum('spaceUR'),
    spaceUL: optNum('spaceUL'),
    spaceLR: optNum('spaceLR'),
    spaceLL: optNum('spaceLL'),
    primaryCdeUR: optNum('primaryCdeUR'),
    primaryCdeUL: optNum('primaryCdeUL'),
    primaryCdeLR: optNum('primaryCdeLR'),
    primaryCdeLL: optNum('primaryCdeLL'),
    castRefToothUR: optNum('castRefToothUR'),
    castRefToothUL: optNum('castRefToothUL'),
    castRefToothLR: optNum('castRefToothLR'),
    castRefToothLL: optNum('castRefToothLL'),
    xrayRefToothUR: optNum('xrayRefToothUR'),
    xrayRefToothUL: optNum('xrayRefToothUL'),
    xrayRefToothLR: optNum('xrayRefToothLR'),
    xrayRefToothLL: optNum('xrayRefToothLL'),
    xrayCanineUR: optNum('xrayCanineUR'),
    xrayCanineUL: optNum('xrayCanineUL'),
    xrayCanineLR: optNum('xrayCanineLR'),
    xrayCanineLL: optNum('xrayCanineLL'),
    xrayPmUR: optNum('xrayPmUR'),
    xrayPmUL: optNum('xrayPmUL'),
    xrayPmLR: optNum('xrayPmLR'),
    xrayPmLL: optNum('xrayPmLL'),
    xrayMagFactor: optNum('xrayMagFactor'),
    intercanineU: optNum('intercanineU'),
    intercanineL: optNum('intercanineL'),
    intermolarU: optNum('intermolarU'),
    intermolarL: optNum('intermolarL'),
    overjet: saved && typeof saved.overjet === 'number' && Number.isFinite(saved.overjet) ? saved.overjet : null,
    overbite: saved && typeof saved.overbite === 'number' && Number.isFinite(saved.overbite) ? saved.overbite : null,
  };
}

function hydrateManualCephFromPatient(patient: PatientCase): Record<string, string> {
  const existingCeph = patient.analyses.find((a) => a.analysisType === 'cephalometric' && !a.isExamplePreview);
  const init: Record<string, string> = {};
  for (const f of MANUAL_CEPH_FIELDS) {
    const m = existingCeph?.metrics.find((x) => x.key === f.key);
    if (m && m.value !== null && m.value !== undefined && Number.isFinite(m.value)) {
      init[f.key] = String(m.value);
    }
  }
  return init;
}

export const AnalysisTab: React.FC<AnalysisTabProps> = ({
  patient,
  lang,
  role,
  actorName,
  actorUserId,
  orthoPerms,
  onChange,
}) => {
  const [subMode, setSubMode] = useState<AnalysisSubMode>('ceph');
  const [stage, setStage] = useState<RecordStage>('T0');
  const [isExampleMode, setIsExampleMode] = useState(false);
  const [saveError, setSaveError] = useState('');

  const hasPerm = (key: OrthoPermissionKey, fallback: boolean): boolean => {
    if (!orthoPerms || !(key in orthoPerms)) return fallback;
    return Boolean(orthoPerms[key]);
  };
  const canApproveMeasurements = hasPerm('ortho.measurement.approve', false);

  const initialCast = useMemo(() => hydrateCastStateFromPatient(patient), [patient]);
  const [toothWidths, setToothWidths] = useState<Record<string, number>>(() => initialCast.toothWidths);
  const [spaceUStr, setSpaceUStr] = useState<string>(() => initialCast.spaceUStr);
  const [spaceLStr, setSpaceLStr] = useState<string>(() => initialCast.spaceLStr);
  const [manualCast, setManualCast] = useState<ManualCastFormState>(() => initialCast.manualCast);
  const [lastSyncedTooth, setLastSyncedTooth] = useState<{ fdi: string; mm: number } | null>(null);

  const [dentitionStage, setDentitionStage] = useState<DentitionStage>(() => inferInitialDentitionStage(patient));
  const [manualLabView, setManualLabView] = useState<'permanent' | 'mixed' | 'ceph'>(() => {
    const st = inferInitialDentitionStage(patient);
    return st === 'mixed' ? 'mixed' : 'permanent';
  });

  const [mixedInput, setMixedInput] = useState<MixedDentitionInputs>(() => hydrateMixedStateFromPatient(patient));
  const [manualCephValues, setManualCephValues] = useState<Record<string, string>>(() => hydrateManualCephFromPatient(patient));

  // Re-hydrate cleanly on patient switch and always cancel Educational Example preview
  useEffect(() => {
    setIsExampleMode(false);
    setSaveError('');
    setLastSyncedTooth(null);
    const hydratedCast = hydrateCastStateFromPatient(patient);
    setToothWidths(hydratedCast.toothWidths);
    setSpaceUStr(hydratedCast.spaceUStr);
    setSpaceLStr(hydratedCast.spaceLStr);
    setManualCast(hydratedCast.manualCast);
    setMixedInput(hydrateMixedStateFromPatient(patient));
    setManualCephValues(hydrateManualCephFromPatient(patient));
    const inferredStage = inferInitialDentitionStage(patient);
    setDentitionStage(inferredStage);
    setManualLabView(inferredStage === 'mixed' ? 'mixed' : 'permanent');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patient.id]);

  const handleToggleExampleMode = () => {
    setSaveError('');
    if (!isExampleMode) {
      setIsExampleMode(true);
      setToothWidths({ ...EDUCATIONAL_EXAMPLE_TOOTH_WIDTHS });
      setSpaceUStr(String(EDUCATIONAL_EXAMPLE_SPACE_AVAILABLE.upper));
      setSpaceLStr(String(EDUCATIONAL_EXAMPLE_SPACE_AVAILABLE.lower));
      const exCast = EDUCATIONAL_EXAMPLE_PERMANENT_CAST;
      const lc = exCast.littleContacts || [1.0, 1.5, 1.0, 1.5, 0.5];
      setManualCast({
        intercanineU: String(exCast.intercanineU ?? ''),
        intercanineL: String(exCast.intercanineL ?? ''),
        interpremolarU: String(exCast.interpremolarU ?? ''),
        premolarDiameterPmdU: String(exCast.premolarDiameterPmdU ?? ''),
        intermolarU: String(exCast.intermolarU ?? ''),
        intermolarL: String(exCast.intermolarL ?? ''),
        anteriorArchLenU: String(exCast.anteriorArchLenU ?? ''),
        premolarBasalWidthU: String(exCast.premolarBasalWidthU ?? ''),
        curveOfSpee: String(exCast.curveOfSpee ?? ''),
        overjet: String(exCast.overjet ?? ''),
        overbite: String(exCast.overbite ?? ''),
        little1: String(lc[0] ?? ''),
        little2: String(lc[1] ?? ''),
        little3: String(lc[2] ?? ''),
        little4: String(lc[3] ?? ''),
        little5: String(lc[4] ?? ''),
        fl42: String(exCast.flWidths?.['42'] ?? ''),
        fl41: String(exCast.flWidths?.['41'] ?? ''),
        fl31: String(exCast.flWidths?.['31'] ?? ''),
        fl32: String(exCast.flWidths?.['32'] ?? ''),
      });
      setMixedInput({ ...EDUCATIONAL_EXAMPLE_MIXED_INPUTS, sex: patient.gender });
    } else {
      setIsExampleMode(false);
      const hydratedCast = hydrateCastStateFromPatient(patient);
      setToothWidths(hydratedCast.toothWidths);
      setSpaceUStr(hydratedCast.spaceUStr);
      setSpaceLStr(hydratedCast.spaceLStr);
      setManualCast(hydratedCast.manualCast);
      setMixedInput(hydrateMixedStateFromPatient(patient));
    }
  };

  const spaceU = useMemo(() => parsePositiveNum(spaceUStr), [spaceUStr]);
  const spaceL = useMemo(() => parsePositiveNum(spaceLStr), [spaceLStr]);

  const setToothWidthFromInput = (fdi: string, raw: string) => {
    const parsed = parsePositiveNum(raw);
    setToothWidths((prev) => {
      const next = { ...prev };
      if (parsed === null) {
        delete next[fdi];
      } else {
        next[fdi] = parsed;
      }
      return next;
    });
  };

  const boltonStats = useMemo(
    () => computeBoltonAndSpace(toothWidths, spaceU, spaceL, dentitionStage),
    [toothWidths, spaceU, spaceL, dentitionStage],
  );

  const permSuite = useMemo(
    () =>
      computePermanentModelSuite(
        toothWidths,
        spaceU,
        spaceL,
        {
          intercanineU: parsePositiveNum(manualCast.intercanineU),
          intercanineL: parsePositiveNum(manualCast.intercanineL),
          interpremolarU: parsePositiveNum(manualCast.interpremolarU),
          premolarDiameterPmdU: parsePositiveNum(manualCast.premolarDiameterPmdU),
          intermolarU: parsePositiveNum(manualCast.intermolarU),
          intermolarL: parsePositiveNum(manualCast.intermolarL),
          anteriorArchLenU: parsePositiveNum(manualCast.anteriorArchLenU),
          premolarBasalWidthU: parsePositiveNum(manualCast.premolarBasalWidthU),
          curveOfSpee: parseNonNegativeNum(manualCast.curveOfSpee),
          overjet: manualCast.overjet.trim() === '' ? null : Number(manualCast.overjet),
          overbite: manualCast.overbite.trim() === '' ? null : Number(manualCast.overbite),
          littleContacts: [
            parseNonNegativeNum(manualCast.little1),
            parseNonNegativeNum(manualCast.little2),
            parseNonNegativeNum(manualCast.little3),
            parseNonNegativeNum(manualCast.little4),
            parseNonNegativeNum(manualCast.little5),
          ],
          flWidths: {
            '42': parsePositiveNum(manualCast.fl42),
            '41': parsePositiveNum(manualCast.fl41),
            '31': parsePositiveNum(manualCast.fl31),
            '32': parsePositiveNum(manualCast.fl32),
          },
        },
        dentitionStage,
      ),
    [toothWidths, spaceU, spaceL, manualCast, dentitionStage],
  );

  const mixedSuite = useMemo(
    () => computeMixedDentitionSuite({ ...mixedInput, dentitionType: dentitionStage }),
    [mixedInput, dentitionStage],
  );

  const default3dMedia = useMemo(
    () => patient.media.find((m) => m.mediaKind === 'model3d' && m.stage === stage) ||
      patient.media.find((m) => m.mediaKind === 'model3d') ||
      null,
    [patient.media, stage],
  );

  const defaultDicomMedia = useMemo(
    () => patient.media.find((m) => m.mediaKind === 'dicom' && m.stage === stage) ||
      patient.media.find((m) => m.mediaKind === 'dicom') ||
      null,
    [patient.media, stage],
  );

  const fmtNum = (val: number | null | undefined, fallback = '—'): string =>
    val === null || val === undefined || !Number.isFinite(val) ? fallback : String(val);

  const fmtSigned = (val: number | null | undefined, fallback = '—'): string => {
    if (val === null || val === undefined || !Number.isFinite(val)) return fallback;
    return val > 0 ? `+${val}` : String(val);
  };

  const discTone = (val: number | null | undefined, warnBelow = 0, dangerBelow = -2.5): string => {
    if (val === null || val === undefined || !Number.isFinite(val)) return 'text-navy-400';
    if (val < dangerBelow) return 'text-rose-700';
    if (val < warnBelow) return 'text-amber-700';
    return 'text-emerald-700';
  };

  const handleSaveBolton = (includeManualCast = false) => {
    if (isExampleMode) {
      setSaveError(
        tr(
          lang,
          'وضع المثال التعليمي مفعّل حاليًا — أوقف المثال التعليمي أولًا وأدخل قياسات المريض الحقيقية قبل الحفظ.',
          'Educational Example preview is active — turn off the example mode and enter real patient measurements before saving.',
        ),
      );
      return;
    }
    if (!boltonStats.dentitionGuardValid) {
      setSaveError(
        (lang === 'ar' ? boltonStats.dentitionGuardWarningAr : boltonStats.dentitionGuardWarningEn) ||
          tr(lang, 'تحاليل النماذج الدائمة تتطلب مرحلة إطباق دائم.', 'Permanent cast analyses require permanent dentition.'),
      );
      return;
    }

    const boltonRef = CLINICAL_ANALYSIS_REFERENCES.bolton_1958;
    const careyRef = CLINICAL_ANALYSIS_REFERENCES.carey_arch_perimeter_1949;
    const pontRef = CLINICAL_ANALYSIS_REFERENCES.pont_1909_contextual;
    const ashleyRef = CLINICAL_ANALYSIS_REFERENCES.ashley_howe_1947;
    const littleRef = CLINICAL_ANALYSIS_REFERENCES.little_1975_peck_1972;
    const srcKind = includeManualCast ? ('manual_caliper_cast' as const) : ('scanner_3d_mesh' as const);

    const icwU = parsePositiveNum(manualCast.intercanineU);
    const icwL = parsePositiveNum(manualCast.intercanineL);
    const ipwU = parsePositiveNum(manualCast.interpremolarU);
    const pmdU = parsePositiveNum(manualCast.premolarDiameterPmdU);
    const imwU = parsePositiveNum(manualCast.intermolarU);
    const imwL = parsePositiveNum(manualCast.intermolarL);
    const luU = parsePositiveNum(manualCast.anteriorArchLenU);
    const pmbawU = parsePositiveNum(manualCast.premolarBasalWidthU);
    const speeVal = parseNonNegativeNum(manualCast.curveOfSpee);
    const ojVal = manualCast.overjet.trim() === '' || Number.isNaN(Number(manualCast.overjet)) ? null : Number(manualCast.overjet);
    const obVal = manualCast.overbite.trim() === '' || Number.isNaN(Number(manualCast.overbite)) ? null : Number(manualCast.overbite);

    const rawCastMetrics: Array<AnalysisMetric | null> = includeManualCast
      ? [
          icwU !== null
            ? {
                key: 'CAST_ICW_U',
                labelAr: 'العرض بين الأنياب العلوي (3-3 U)',
                labelEn: 'Upper Intercanine Width',
                value: icwU,
                unit: 'mm',
                normRange: '34 ± 2 mm',
                formulaDesc: 'قياس بالفرجار اليدوي على القالب',
                interpretation: `${icwU} mm`,
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: careyRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
              }
            : null,
          icwL !== null
            ? {
                key: 'CAST_ICW_L',
                labelAr: 'العرض بين الأنياب السفلي (3-3 L)',
                labelEn: 'Lower Intercanine Width',
                value: icwL,
                unit: 'mm',
                normRange: '26 ± 1.5 mm',
                formulaDesc: 'قياس بالفرجار اليدوي على القالب',
                interpretation: `${icwL} mm`,
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: careyRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
              }
            : null,
          ipwU !== null
            ? {
                key: 'CAST_IPW_U',
                labelAr: 'العرض بين الضواحك العلوي (4-4 U)',
                labelEn: 'Upper Interpremolar Width (4-4)',
                value: ipwU,
                unit: 'mm',
                normRange: `Pont: ${fmtNum(permSuite.pontPremolarIdeal)} mm`,
                formulaDesc: 'الحفرة الوحشية للضاحكين الأولين (Distal pits 14–24)',
                interpretation: `فرق بونت (سياقي): ${fmtSigned(permSuite.pontPremolarDiff)} مم`,
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: pontRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
                limitationsAr: pontRef.limitationsAr,
              }
            : null,
          imwU !== null
            ? {
                key: 'CAST_IMW_U',
                labelAr: 'العرض بين الأضراس العلوي (6-6 U)',
                labelEn: 'Upper Intermolar Width (6-6)',
                value: imwU,
                unit: 'mm',
                normRange: `Pont: ${fmtNum(permSuite.pontMolarIdeal)} mm`,
                formulaDesc: 'الحفرة الأنسية للضرسين الأولين (Mesial pits 16–26)',
                interpretation: `فرق بونت (سياقي): ${fmtSigned(permSuite.pontMolarDiff)} مم`,
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: pontRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
                limitationsAr: pontRef.limitationsAr,
              }
            : null,
          imwL !== null
            ? {
                key: 'CAST_IMW_L',
                labelAr: 'العرض بين الأضراس السفلي (6-6 L)',
                labelEn: 'Lower Intermolar Width',
                value: imwL,
                unit: 'mm',
                normRange: '41 ± 2.5 mm',
                formulaDesc: 'قياس بالفرجار اليدوي على القالب',
                interpretation: `${imwL} mm`,
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: careyRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
              }
            : null,
          permSuite.pontPremolarIdeal !== null
            ? {
                key: 'PONT_44_IDEAL',
                labelAr: 'بونت السياقي 4-4 (Pont Premolar — استرشادي فقط)',
                labelEn: "Pont's Contextual 4-4 Reference",
                value: permSuite.pontPremolarIdeal,
                unit: 'mm',
                normRange: 'SI × 100 / 80 (Contextual)',
                formulaDesc: `SI=${fmtNum(permSuite.siUpper)} mm · Linder-Harth: ${fmtNum(permSuite.linderPremolarIdeal)} mm`,
                interpretation:
                  permSuite.pontPremolarDiff === null
                    ? 'سياقي فقط — أدخل عرض 4-4 الفعلي للمقارنة'
                    : permSuite.pontPremolarDiff < -1
                    ? 'سياقي استرشادي فقط: أضيق من مرجع بونت (لا يبنى عليه قرار منفرد)'
                    : 'سياقي استرشادي فقط: ضمن نطاق مرجع بونت',
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: pontRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
                limitationsAr: pontRef.limitationsAr,
              }
            : null,
          permSuite.pontMolarIdeal !== null
            ? {
                key: 'PONT_66_IDEAL',
                labelAr: 'بونت السياقي 6-6 (Pont Molar — استرشادي فقط)',
                labelEn: "Pont's Contextual 6-6 Reference",
                value: permSuite.pontMolarIdeal,
                unit: 'mm',
                normRange: 'SI × 100 / 64 (Contextual)',
                formulaDesc: `Linder-Harth: ${fmtNum(permSuite.linderMolarIdeal)} mm`,
                interpretation:
                  permSuite.pontMolarDiff === null
                    ? 'سياقي فقط — أدخل عرض 6-6 الفعلي للمقارنة'
                    : permSuite.pontMolarDiff < -1
                    ? 'سياقي استرشادي فقط: أضيق من مرجع بونت'
                    : 'سياقي استرشادي فقط: ضمن نطاق مرجع بونت',
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: pontRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
                limitationsAr: pontRef.limitationsAr,
              }
            : null,
          luU !== null
            ? {
                key: 'KORKHAUS_LU',
                labelAr: 'طول القوس الأمامي كوركهاوس (Korkhaus Lu — سياقي)',
                labelEn: 'Korkhaus Anterior Arch Length',
                value: luU,
                unit: 'mm',
                normRange: `Ideal: ${fmtNum(permSuite.korkhausIdealLu)} mm`,
                formulaDesc: 'SI × 100 / 160',
                interpretation:
                  permSuite.korkhausDiff === null
                    ? `${luU} mm`
                    : permSuite.korkhausDiff > 1.5
                    ? 'بروز أمامي علوي (+)'
                    : permSuite.korkhausDiff < -1.5
                    ? 'تراجع/انكفاء أمامي (-)'
                    : 'طول قوس أمامي متزن',
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: pontRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
                limitationsAr: pontRef.limitationsAr,
              }
            : null,
          pmdU !== null
            ? {
                key: 'ASHLEY_PMD',
                labelAr: 'عرض الضواحك آشلي-هاو (PMD 14–24)',
                labelEn: 'Ashley-Howe Premolar Diameter (PMD)',
                value: pmdU,
                unit: 'mm',
                normRange: `PMBAW > PMD (Δ ${fmtSigned(permSuite.ashleyExpansionDiff)} mm)`,
                formulaDesc: 'رؤوس الحدبات الدهليزية للضواحك الأولى (Buccal cusps 14–24)',
                interpretation: permSuite.ashleyInferenceI,
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: ashleyRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
                limitationsAr: ashleyRef.limitationsAr,
              }
            : null,
          pmbawU !== null
            ? {
                key: 'ASHLEY_PMBAW',
                labelAr: 'عرض القاعدة الذروية (Ashley-Howe PMBAW)',
                labelEn: 'Ashley-Howe Basal Arch Width',
                value: pmbawU,
                unit: 'mm',
                normRange: 'PMBAW% ≥ 44%',
                formulaDesc: 'الحفرة النابية فوق الضاحك الأول (Canine fossa 14–24)',
                interpretation: permSuite.ashleyInferenceI,
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: ashleyRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
                limitationsAr: ashleyRef.limitationsAr,
              }
            : null,
          permSuite.ashleyHowePct !== null
            ? {
                key: 'ASHLEY_HOWE_PCT',
                labelAr: 'نسبة آشلي-هاو (Ashley-Howe %)',
                labelEn: 'Ashley-Howe Basal Ratio',
                value: permSuite.ashleyHowePct,
                unit: '%',
                normRange: '≥ 44% (Non-Ex)',
                formulaDesc: 'PMBAW / TTM (Sum 16..26) × 100',
                interpretation: `${permSuite.ashleyHoweCategory} · ${permSuite.ashleyInferenceI}`,
                requiresCalibration: false,
                source: srcKind,
                referenceCitation: ashleyRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
                limitationsAr: ashleyRef.limitationsAr,
              }
            : null,
          permSuite.littleSum !== null
            ? {
                key: 'LITTLE_IRREG',
                labelAr: "مؤشر ليتل لعدم الانتظام (Little's Index)",
                labelEn: "Little's Irregularity Index",
                value: permSuite.littleSum,
                unit: 'mm',
                normRange: '0 – 3 mm (Minimal)',
                formulaDesc: 'مجموع إزاحة نقاط التماس الخمس السفلية',
                interpretation: permSuite.littleSeverity ?? '',
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: littleRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
                limitationsAr: littleRef.limitationsAr,
              }
            : null,
          permSuite.peck41 !== null
            ? {
                key: 'PECK_41',
                labelAr: 'مؤشر بيك وبيك #41 (Peck & Peck)',
                labelEn: 'Peck & Peck Index #41',
                value: permSuite.peck41,
                unit: '%',
                normRange: '88% – 92%',
                formulaDesc: 'MD / FL × 100',
                interpretation: permSuite.peck41 > 92 ? 'مناسب للبرد الجانبي (IPR)' : 'ضمن النسبة المثالية',
                requiresCalibration: false,
                source: srcKind,
                referenceCitation: littleRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
              }
            : null,
          permSuite.peck31 !== null
            ? {
                key: 'PECK_31',
                labelAr: 'مؤشر بيك وبيك #31 (Peck & Peck)',
                labelEn: 'Peck & Peck Index #31',
                value: permSuite.peck31,
                unit: '%',
                normRange: '88% – 92%',
                formulaDesc: 'MD / FL × 100',
                interpretation: permSuite.peck31 > 92 ? 'مناسب للبرد الجانبي (IPR)' : 'ضمن النسبة المثالية',
                requiresCalibration: false,
                source: srcKind,
                referenceCitation: littleRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
              }
            : null,
          permSuite.peck42 !== null
            ? {
                key: 'PECK_42',
                labelAr: 'مؤشر بيك وبيك #42 (Peck & Peck)',
                labelEn: 'Peck & Peck Index #42',
                value: permSuite.peck42,
                unit: '%',
                normRange: '90% – 95%',
                formulaDesc: 'MD / FL × 100',
                interpretation: permSuite.peck42 > 95 ? 'مناسب للبرد الجانبي (IPR)' : 'ضمن النسبة المثالية',
                requiresCalibration: false,
                source: srcKind,
                referenceCitation: littleRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
              }
            : null,
          permSuite.peck32 !== null
            ? {
                key: 'PECK_32',
                labelAr: 'مؤشر بيك وبيك #32 (Peck & Peck)',
                labelEn: 'Peck & Peck Index #32',
                value: permSuite.peck32,
                unit: '%',
                normRange: '90% – 95%',
                formulaDesc: 'MD / FL × 100',
                interpretation: permSuite.peck32 > 95 ? 'مناسب للبرد الجانبي (IPR)' : 'ضمن النسبة المثالية',
                requiresCalibration: false,
                source: srcKind,
                referenceCitation: littleRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
              }
            : null,
          permSuite.careyNetLower !== null
            ? {
                key: 'CAREY_NET_L',
                labelAr: 'تحليل كاري السفلي الصافي (Carey Net)',
                labelEn: "Carey's Net Lower Discrepancy",
                value: permSuite.careyNetLower,
                unit: 'mm',
                normRange: '0 ± 1 mm',
                formulaDesc: 'Space Available (6M–6M) − Sum(45..35) − Spee Compensation',
                interpretation: permSuite.careyPlan ?? '',
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: careyRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
                limitationsAr: careyRef.limitationsAr,
              }
            : null,
          speeVal !== null
            ? {
                key: 'CAST_SPEE',
                labelAr: 'عمق قوس سبي (Curve of Spee)',
                labelEn: 'Curve of Spee Depth',
                value: speeVal,
                unit: 'mm',
                normRange: '0 – 2.0 mm',
                formulaDesc: 'قياس يدوي على القالب السفلي',
                interpretation: speeVal > 2 ? 'قوس سبي عميق' : 'ضمن الطبيعي',
                requiresCalibration: true,
                source: srcKind,
                referenceCitation: careyRef.citation,
                formulaVersion: ORTHO_FORMULA_VERSION,
              }
            : null,
          ojVal !== null
            ? {
                key: 'CAST_OJ',
                labelAr: 'التراكب الأفقي (Overjet)',
                labelEn: 'Manual Overjet',
                value: ojVal,
                unit: 'mm',
                normRange: '2 – 3 mm',
                formulaDesc: 'قياس يدوي بالمسطرة/الفرجار',
                interpretation: `${ojVal} mm`,
                requiresCalibration: true,
                source: srcKind,
                formulaVersion: ORTHO_FORMULA_VERSION,
              }
            : null,
          obVal !== null
            ? {
                key: 'CAST_OB',
                labelAr: 'التراكب العمودي (Overbite)',
                labelEn: 'Manual Overbite',
                value: obVal,
                unit: 'mm',
                normRange: '2 – 3 mm',
                formulaDesc: 'قياس يدوي بالمسطرة/الفرجار',
                interpretation: `${obVal} mm`,
                requiresCalibration: true,
                source: srcKind,
                formulaVersion: ORTHO_FORMULA_VERSION,
              }
            : null,
        ]
      : [];

    const coreBoltonMetrics: Array<AnalysisMetric | null> = [
      boltonStats.anteriorRatio !== null
        ? {
            key: 'BOLTON_ANT',
            labelAr: 'نسبة بولتون الأمامية (6 أسنان)',
            labelEn: 'Bolton Anterior Ratio',
            value: boltonStats.anteriorRatio,
            unit: '%',
            normRange: '77.2% ± 1.65%',
            formulaDesc: 'Lower 6 / Upper 6 × 100',
            interpretation:
              Math.abs(boltonStats.anteriorRatio - 77.2) <= 1.65
                ? `ضمن النطاق الطبيعي (${boltonStats.anteriorExcess} مم)`
                : `${boltonStats.anteriorExcessArch === 'lower' ? 'زيادة سفلية' : 'زيادة علوية'} (${boltonStats.anteriorExcess} مم)`,
            requiresCalibration: false,
            source: srcKind,
            referenceCitation: boltonRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: boltonRef.limitationsAr,
          }
        : null,
      boltonStats.overallRatio !== null
        ? {
            key: 'BOLTON_ALL',
            labelAr: 'نسبة بولتون الكلية (12 سن)',
            labelEn: 'Bolton Overall Ratio',
            value: boltonStats.overallRatio,
            unit: '%',
            normRange: '91.3% ± 1.91%',
            formulaDesc: 'Lower 12 / Upper 12 × 100',
            interpretation:
              Math.abs(boltonStats.overallRatio - 91.3) <= 1.91
                ? `ضمن النطاق الطبيعي (${boltonStats.overallExcess} مم)`
                : `${boltonStats.overallExcessArch === 'lower' ? 'زيادة سفلية كلية' : 'زيادة علوية كلية'} (${boltonStats.overallExcess} مم)`,
            requiresCalibration: false,
            source: srcKind,
            referenceCitation: boltonRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: boltonRef.limitationsAr,
          }
        : null,
      boltonStats.upperDiscrepancy !== null
        ? {
            key: 'SPACE_DISC_U',
            labelAr: 'فرق المسافة العلوي (Arch Perimeter 5–5)',
            labelEn: 'Upper Space Discrepancy (5–5)',
            value: boltonStats.upperDiscrepancy,
            unit: 'mm',
            normRange: '0 mm ± 1 mm',
            formulaDesc: 'Space Available (6M–6M) − Sum(15..25)',
            interpretation: permSuite.upperArchPlan ?? '',
            requiresCalibration: true,
            source: srcKind,
            referenceCitation: careyRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: careyRef.limitationsAr,
          }
        : null,
      boltonStats.lowerDiscrepancy !== null
        ? {
            key: 'SPACE_DISC_L',
            labelAr: 'فرق المسافة السفلي (Carey 5–5)',
            labelEn: 'Lower Space Discrepancy (5–5)',
            value: boltonStats.lowerDiscrepancy,
            unit: 'mm',
            normRange: '0 mm ± 1 mm',
            formulaDesc: 'Space Available (6M–6M) − Sum(45..35)',
            interpretation: permSuite.careyPlan ?? '',
            requiresCalibration: true,
            source: srcKind,
            referenceCitation: careyRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: careyRef.limitationsAr,
          }
        : null,
    ];

    const finalMetrics = [...coreBoltonMetrics, ...rawCastMetrics].filter((x): x is AnalysisMetric => x !== null);
    if (finalMetrics.length === 0) {
      setSaveError(
        tr(
          lang,
          'لا يمكن حفظ تحليل فارغ أو ناقص القياسات الضرورية — أدخل عروض الأسنان الكاملة المطلوبة للتحليل بالمليمتر أولاً (الفراغ لا يُحسب صفرًا).',
          'Cannot save an incomplete or empty cast analysis — enter the required tooth widths / cast dimensions first (empty is never treated as 0).',
        ),
      );
      return;
    }

    setSaveError('');
    const version = patient.analyses.filter((a) => a.analysisType === 'cast_bolton').length + 1;
    const nowIso = new Date().toISOString();
    const shouldApprove = canApproveMeasurements && boltonStats.dentitionGuardValid;
    const newAnalysis: MeasurementAnalysis = {
      id: `ana-bolton-${Date.now()}`,
      version,
      stage,
      analysisType: 'cast_bolton',
      dentitionType: 'permanent',
      templateName: includeManualCast
        ? tr(
            lang,
            'تحاليل الأسنان الدائمة الكاملة (بولتون / بونت السياقي / ليندر-هارث / كوركهاوس / آشلي-هاو / ليتل / بيك / كاري)',
            'Complete Permanent Dentition Analyses (Bolton, Contextual Pont, Linder-Harth, Korkhaus, Ashley-Howe, Little, Peck, Carey)',
          )
        : 'Bolton & 3D Arch Space Discrepancy',
      normSource: includeManualCast
        ? 'Bolton (1958), Carey (1949), Ashley-Howe (1947), Little (1975), Peck & Peck (1972), Contextual Pont (1909)'
        : 'Bolton (1958) — Anterior 77.2%, Overall 91.3%',
      calibrationValid: true,
      calibrationSource: includeManualCast
        ? tr(lang, 'إدخال يدوي معاير للأسنان الدائمة (mm)', 'Calibrated Permanent Dentition Cast Entry (mm)')
        : tr(lang, 'قياسات الأسنان (مم / مسح ثلاثي الأبعاد)', 'Direct mm / 3D Scanner Tooth Widths'),
      measurementSource: srcKind,
      unitSystem: 'metric_mm_deg',
      formulaVersion: ORTHO_FORMULA_VERSION,
      isExamplePreview: false,
      landmarks: {},
      toothWidths,
      spaceAvailableUpper: spaceU ?? undefined,
      spaceAvailableLower: spaceL ?? undefined,
      metrics: finalMetrics,
      examiner: actorName,
      createdAt: nowIso,
      scientificSource: `${boltonRef.citation} | ${ashleyRef.citation} | ${littleRef.citation}`,
      approvalStatus: shouldApprove ? 'approved' : 'draft',
      approvedVersion: shouldApprove ? version : undefined,
      approvedBy: shouldApprove ? actorName : undefined,
      approvedByUserId: shouldApprove ? actorUserId : undefined,
      approvedAt: shouldApprove ? nowIso : undefined,
    };
    onChange(
      { ...patient, analyses: [newAnalysis, ...patient.analyses] },
      {
        ar: includeManualCast
          ? `حفظ حزمة تحاليل الأسنان الدائمة الكاملة (${stage})`
          : `حفظ تحليل بولتون والنماذج (${stage})`,
        en: includeManualCast
          ? `Saved Complete Permanent Dentition Analyses (${stage})`
          : `Saved Bolton Analysis (${stage})`,
      },
    );
  };

  const handleSaveMixedDentition = () => {
    if (isExampleMode) {
      setSaveError(
        tr(
          lang,
          'وضع المثال التعليمي مفعّل حاليًا — أوقف المثال التعليمي أولًا وأدخل قياسات المريض الحقيقية قبل الحفظ.',
          'Educational Example preview is active — turn off example mode and enter real patient measurements before saving.',
        ),
      );
      return;
    }
    if (!mixedSuite.dentitionGuardValid) {
      setSaveError(
        (lang === 'ar' ? mixedSuite.dentitionGuardWarningAr : mixedSuite.dentitionGuardWarningEn) ||
          tr(lang, 'تحاليل الإطباق المختلط تتطلب مرحلة إطباق مختلط.', 'Mixed dentition analyses require mixed dentition stage.'),
      );
      return;
    }

    const moyersRef = CLINICAL_ANALYSIS_REFERENCES.moyers_1988;
    const tjRef = CLINICAL_ANALYSIS_REFERENCES.tanaka_johnston_1974;
    const nanceHuckabaRef = CLINICAL_ANALYSIS_REFERENCES.nance_1947_huckaba_1964;
    const sexLabel = mixedInput.sex === 'male' ? 'ذكر Male' : 'أنثى Female';

    const avgCanineU =
      mixedSuite.effCanineUR !== null && mixedSuite.effCanineUL !== null
        ? Number(((mixedSuite.effCanineUR + mixedSuite.effCanineUL) / 2).toFixed(1))
        : null;
    const avgCanineL =
      mixedSuite.effCanineLR !== null && mixedSuite.effCanineLL !== null
        ? Number(((mixedSuite.effCanineLR + mixedSuite.effCanineLL) / 2).toFixed(1))
        : null;
    const staleyTotalL =
      mixedSuite.staleyDiscLR !== null && mixedSuite.staleyDiscLL !== null
        ? Number((mixedSuite.staleyDiscLR + mixedSuite.staleyDiscLL).toFixed(1))
        : null;

    const candidateMetrics: Array<AnalysisMetric | null> = [
      mixedSuite.totalPostSpaceUpper !== null
        ? {
            key: 'SPACE_AVAIL_U',
            labelAr: 'المساحة المتاحة الخلفية/الكلية علوي (Space Avail U)',
            labelEn: 'Upper Space Available (Post / Arch)',
            value: mixedSuite.totalPostSpaceUpper,
            unit: 'mm',
            normRange: `Arch: ${fmtNum(mixedSuite.totalSpaceAvailUpper)} mm`,
            formulaDesc: `UR (${fmtNum(mixedSuite.effectiveSpaceUR)}) + UL (${fmtNum(mixedSuite.effectiveSpaceUL)})`,
            interpretation: `محيط القوس الكلي: ${fmtNum(mixedSuite.totalSpaceAvailUpper)} مم`,
            requiresCalibration: true,
            source: 'manual_caliper_cast',
            referenceCitation: tjRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
          }
        : null,
      mixedSuite.totalPostSpaceLower !== null
        ? {
            key: 'SPACE_AVAIL_L',
            labelAr: 'المساحة المتاحة الخلفية/الكلية سفلي (Space Avail L)',
            labelEn: 'Lower Space Available (Post / Arch)',
            value: mixedSuite.totalPostSpaceLower,
            unit: 'mm',
            normRange: `Arch: ${fmtNum(mixedSuite.totalSpaceAvailLower)} mm`,
            formulaDesc: `LR (${fmtNum(mixedSuite.effectiveSpaceLR)}) + LL (${fmtNum(mixedSuite.effectiveSpaceLL)})`,
            interpretation: `محيط القوس الكلي: ${fmtNum(mixedSuite.totalSpaceAvailLower)} مم`,
            requiresCalibration: true,
            source: 'manual_caliper_cast',
            referenceCitation: tjRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
          }
        : null,
      avgCanineU !== null
        ? {
            key: 'UNERUPTED_CANINE_U',
            labelAr: 'عرض الناب العلوي غير البازغ (3) — المعتمد',
            labelEn: 'Unerupted Upper Canine (3) Width',
            value: avgCanineU,
            unit: 'mm',
            normRange: `Pred: ${fmtNum(mixedSuite.predictedCanineU)} mm`,
            formulaDesc: mixedInput.canineSource === 'predicted' ? 'Incisor-based Prediction' : 'Huckaba True X-Ray (3)',
            interpretation: `X-ray UR/UL: ${fmtNum(mixedSuite.huckabaTrueCanineUR)}/${fmtNum(mixedSuite.huckabaTrueCanineUL)} مم`,
            requiresCalibration: true,
            source: mixedInput.canineSource === 'predicted' ? 'manual_caliper_cast' : 'radiographic_calibrated',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: nanceHuckabaRef.limitationsAr,
          }
        : null,
      avgCanineL !== null
        ? {
            key: 'UNERUPTED_CANINE_L',
            labelAr: 'عرض الناب السفلي غير البازغ (3) — المعتمد',
            labelEn: 'Unerupted Lower Canine (3) Width',
            value: avgCanineL,
            unit: 'mm',
            normRange: `Pred: ${fmtNum(mixedSuite.predictedCanineL)} mm`,
            formulaDesc: mixedInput.canineSource === 'predicted' ? 'Incisor-based Prediction' : 'Huckaba True X-Ray (3)',
            interpretation: `X-ray LR/LL: ${fmtNum(mixedSuite.huckabaTrueCanineLR)}/${fmtNum(mixedSuite.huckabaTrueCanineLL)} مم`,
            requiresCalibration: true,
            source: mixedInput.canineSource === 'predicted' ? 'manual_caliper_cast' : 'radiographic_calibrated',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: nanceHuckabaRef.limitationsAr,
          }
        : null,
      mixedSuite.sumLowerIncisors !== null
        ? {
            key: 'MIXED_LOWER4_SUM',
            labelAr: 'مجموع القواطع السفلية الأربعة (42–32)',
            labelEn: 'Sum of Lower 4 Incisors',
            value: mixedSuite.sumLowerIncisors,
            unit: 'mm',
            normRange: '21.0 – 24.0 mm',
            formulaDesc: '42 + 41 + 31 + 32',
            interpretation: `جنس: ${sexLabel}`,
            requiresCalibration: true,
            source: 'manual_caliper_cast',
            referenceCitation: moyersRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
          }
        : null,
      mixedSuite.moyersTotalUpperDisc !== null
        ? {
            key: 'MOYERS_DISC_U',
            labelAr: `فرق المسافة العلوي بمويرز (${mixedInput.moyersConfidence}%)`,
            labelEn: 'Moyers Total Upper Discrepancy',
            value: mixedSuite.moyersTotalUpperDisc,
            unit: 'mm',
            normRange: `Pred/Quad: ${fmtNum(mixedSuite.moyersUpperQuad)} mm`,
            formulaDesc: `(UR ${fmtNum(mixedSuite.moyersDiscUR)}) + (UL ${fmtNum(mixedSuite.moyersDiscUL)})`,
            interpretation: mixedSuite.moyersTotalUpperDisc < 0 ? 'عجز مساحة علوي متوقع' : 'مسافة علوية كافية',
            requiresCalibration: true,
            source: 'manual_caliper_cast',
            referenceCitation: moyersRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: moyersRef.limitationsAr,
          }
        : null,
      mixedSuite.moyersTotalLowerDisc !== null
        ? {
            key: 'MOYERS_DISC_L',
            labelAr: `فرق المسافة السفلي بمويرز (${mixedInput.moyersConfidence}%)`,
            labelEn: 'Moyers Total Lower Discrepancy',
            value: mixedSuite.moyersTotalLowerDisc,
            unit: 'mm',
            normRange: `Pred/Quad: ${fmtNum(mixedSuite.moyersLowerQuad)} mm`,
            formulaDesc: `(LR ${fmtNum(mixedSuite.moyersDiscLR)}) + (LL ${fmtNum(mixedSuite.moyersDiscLL)})`,
            interpretation: mixedSuite.moyersTotalLowerDisc < 0 ? 'عجز مساحة سفلي متوقع' : 'مسافة سفلية كافية',
            requiresCalibration: true,
            source: 'manual_caliper_cast',
            referenceCitation: moyersRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: moyersRef.limitationsAr,
          }
        : null,
      mixedSuite.tjTotalUpperDisc !== null
        ? {
            key: 'TJ_DISC_U',
            labelAr: 'تاناكا وجونستون — فرق العلوي',
            labelEn: 'Tanaka-Johnston Upper Discrepancy',
            value: mixedSuite.tjTotalUpperDisc,
            unit: 'mm',
            normRange: `Quad Pred: ${fmtNum(mixedSuite.tjUpperQuad)} mm`,
            formulaDesc: '(Sum Lower 4 / 2) + 11.0 per side',
            interpretation: mixedSuite.tjTotalUpperDisc < 0 ? 'عجز علوي حسب تاناكا-جونستون' : 'مسافة كافية',
            requiresCalibration: true,
            source: 'manual_caliper_cast',
            referenceCitation: tjRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: tjRef.limitationsAr,
          }
        : null,
      mixedSuite.tjTotalLowerDisc !== null
        ? {
            key: 'TJ_DISC_L',
            labelAr: 'تاناكا وجونستون — فرق السفلي',
            labelEn: 'Tanaka-Johnston Lower Discrepancy',
            value: mixedSuite.tjTotalLowerDisc,
            unit: 'mm',
            normRange: `Quad Pred: ${fmtNum(mixedSuite.tjLowerQuad)} mm`,
            formulaDesc: '(Sum Lower 4 / 2) + 10.5 per side',
            interpretation: mixedSuite.tjTotalLowerDisc < 0 ? 'عجز سفلي حسب تاناكا-جونستون' : 'مسافة كافية',
            requiresCalibration: true,
            source: 'manual_caliper_cast',
            referenceCitation: tjRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: tjRef.limitationsAr,
          }
        : null,
      mixedSuite.nanceRadTotalUpperDisc !== null
        ? {
            key: 'NANCE_RAD_U',
            labelAr: 'نانس بالأشعة (1947) — فرق العلوي (UR+UL)',
            labelEn: 'Nance Radiographic Upper Discrepancy (1947)',
            value: mixedSuite.nanceRadTotalUpperDisc,
            unit: 'mm',
            normRange: `X-ray 3+4+5: ${fmtNum(mixedSuite.nanceRadPredUR)}/${fmtNum(mixedSuite.nanceRadPredUL)} mm`,
            formulaDesc: 'Space Avail − Raw X-ray(3+4+5)',
            interpretation: mixedSuite.nanceRadTotalUpperDisc < 0 ? 'عجز علوي بالأشعة المباشرة (نانس)' : 'مسافة علوية كافية (نانس)',
            requiresCalibration: true,
            source: 'radiographic_calibrated',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: nanceHuckabaRef.limitationsAr,
          }
        : null,
      mixedSuite.nanceRadTotalLowerDisc !== null
        ? {
            key: 'NANCE_RAD_L',
            labelAr: 'نانس بالأشعة (1947) — فرق السفلي (LR+LL)',
            labelEn: 'Nance Radiographic Lower Discrepancy (1947)',
            value: mixedSuite.nanceRadTotalLowerDisc,
            unit: 'mm',
            normRange: `X-ray 3+4+5: ${fmtNum(mixedSuite.nanceRadPredLR)}/${fmtNum(mixedSuite.nanceRadPredLL)} mm`,
            formulaDesc: 'Space Avail − Raw X-ray(3+4+5)',
            interpretation: mixedSuite.nanceRadTotalLowerDisc < 0 ? 'عجز سفلي بالأشعة المباشرة (نانس)' : 'مسافة سفلية كافية (نانس)',
            requiresCalibration: true,
            source: 'radiographic_calibrated',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: nanceHuckabaRef.limitationsAr,
          }
        : null,
      mixedSuite.huckabaTotalUpperDisc !== null
        ? {
            key: 'HUCKABA_DISC_U',
            labelAr: 'تحليل هوكابا (Huckaba) — فرق العلوي (UR+UL)',
            labelEn: 'Huckaba Upper Discrepancy (1964)',
            value: mixedSuite.huckabaTotalUpperDisc,
            unit: 'mm',
            normRange: `True 3+4+5: ${fmtNum(mixedSuite.huckabaPredUR)}/${fmtNum(mixedSuite.huckabaPredUL)} mm`,
            formulaDesc: 'X_true = (M_true × X_xray) / M_xray',
            interpretation: mixedSuite.huckabaTotalUpperDisc < 0 ? 'عجز مساحة علوي شعاعياً (هوكابا)' : 'مسافة علوية كافية (هوكابا)',
            requiresCalibration: true,
            source: 'radiographic_calibrated',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: nanceHuckabaRef.limitationsAr,
          }
        : null,
      mixedSuite.huckabaTotalLowerDisc !== null
        ? {
            key: 'HUCKABA_DISC_L',
            labelAr: 'تحليل هوكابا (Huckaba) — فرق السفلي (LR+LL)',
            labelEn: 'Huckaba Lower Discrepancy (1964)',
            value: mixedSuite.huckabaTotalLowerDisc,
            unit: 'mm',
            normRange: `True 3+4+5: ${fmtNum(mixedSuite.huckabaPredLR)}/${fmtNum(mixedSuite.huckabaPredLL)} mm`,
            formulaDesc: 'X_true = (M_true × X_xray) / M_xray',
            interpretation: mixedSuite.huckabaTotalLowerDisc < 0 ? 'عجز مساحة سفلي شعاعياً (هوكابا)' : 'مسافة سفلية كافية (هوكابا)',
            requiresCalibration: true,
            source: 'radiographic_calibrated',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
            limitationsAr: nanceHuckabaRef.limitationsAr,
          }
        : null,
      mixedSuite.hixonDiscLR !== null
        ? {
            key: 'HIXON_LR',
            labelAr: 'هيكسون وأولدفادر — سفلي يمين (LR)',
            labelEn: 'Hixon & Oldfather Lower Right Disc',
            value: mixedSuite.hixonDiscLR,
            unit: 'mm',
            normRange: `Pred: ${fmtNum(mixedSuite.hixonPredLR)} mm`,
            formulaDesc: 'Hixon-Oldfather Table (1958): Cast(I1+I2) + X-ray(4+5)',
            interpretation: mixedSuite.hixonDiscLR < 0 ? 'عجز يمين سفلي شعاعياً' : 'كفاية مساحة يمين',
            requiresCalibration: true,
            source: 'radiographic_calibrated',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
          }
        : null,
      mixedSuite.hixonDiscLL !== null
        ? {
            key: 'HIXON_LL',
            labelAr: 'هيكسون وأولدفادر — سفلي يسار (LL)',
            labelEn: 'Hixon & Oldfather Lower Left Disc',
            value: mixedSuite.hixonDiscLL,
            unit: 'mm',
            normRange: `Pred: ${fmtNum(mixedSuite.hixonPredLL)} mm`,
            formulaDesc: 'Hixon-Oldfather Table (1958): Cast(I1+I2) + X-ray(4+5)',
            interpretation: mixedSuite.hixonDiscLL < 0 ? 'عجز يسار سفلي شعاعياً' : 'كفاية مساحة يسار',
            requiresCalibration: true,
            source: 'radiographic_calibrated',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
          }
        : null,
      staleyTotalL !== null
        ? {
            key: 'STALEY_KERBER_L',
            labelAr: 'ستالي وكيربر — سفلي إجمالي (LR+LL)',
            labelEn: 'Staley & Kerber Lower Total Disc',
            value: staleyTotalL,
            unit: 'mm',
            normRange: `Pred: ${fmtNum(mixedSuite.staleyPredLR)}/${fmtNum(mixedSuite.staleyPredLL)} mm`,
            formulaDesc: '0.7158×(I1+I2 + X-ray 4+5) + 2.1267',
            interpretation: staleyTotalL < 0 ? 'عجز سفلي (Staley-Kerber)' : 'مسافة كافية',
            requiresCalibration: true,
            source: 'radiographic_calibrated',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
          }
        : null,
      mixedSuite.totalUpperLeeway !== null
        ? {
            key: 'NANCE_LEEWAY_U',
            labelAr: 'فضاء نانس الفائض العلوي (Leeway U)',
            labelEn: 'Nance Upper Leeway Space (Both Sides)',
            value: mixedSuite.totalUpperLeeway,
            unit: 'mm',
            normRange: '~ 1.8 mm (0.9/side)',
            formulaDesc: '(c+d+e) − True(3+4+5)',
            interpretation: mixedSuite.totalUpperLeeway > 0 ? 'فضاء فائض متاح بالعلوي' : 'انعدام فضاء فائض علوي',
            requiresCalibration: true,
            source: 'radiographic_calibrated',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
          }
        : null,
      mixedSuite.totalLowerLeeway !== null
        ? {
            key: 'NANCE_LEEWAY_L',
            labelAr: 'فضاء نانس الفائض السفلي (Leeway L)',
            labelEn: 'Nance Lower Leeway Space (Both Sides)',
            value: mixedSuite.totalLowerLeeway,
            unit: 'mm',
            normRange: '~ 3.4 mm (1.7/side)',
            formulaDesc: '(c+d+e) − True(3+4+5)',
            interpretation: mixedSuite.totalLowerLeeway > 0 ? 'فضاء فائض سفلي لحل الازدحام' : 'فضاء فائض منخفض',
            requiresCalibration: true,
            source: 'radiographic_calibrated',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
          }
        : null,
      mixedSuite.upperIncisorLiability !== null
        ? {
            key: 'INCISOR_LIAB_U',
            labelAr: 'عجز القواطع العلوي (Incisor Liability U)',
            labelEn: 'Upper Incisor Liability',
            value: mixedSuite.upperIncisorLiability,
            unit: 'mm',
            normRange: '~ 7.6 mm',
            formulaDesc: 'Perm(12..22) − Primary(52..62)',
            interpretation: `${mixedSuite.upperIncisorLiability} مم فرق حجم القواطع`,
            requiresCalibration: true,
            source: 'manual_caliper_cast',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
          }
        : null,
      mixedSuite.lowerIncisorLiability !== null
        ? {
            key: 'INCISOR_LIAB_L',
            labelAr: 'عجز القواطع السفلي (Incisor Liability L)',
            labelEn: 'Lower Incisor Liability',
            value: mixedSuite.lowerIncisorLiability,
            unit: 'mm',
            normRange: '~ 6.0 mm',
            formulaDesc: 'Perm(42..32) − Primary(82..72)',
            interpretation: `${mixedSuite.lowerIncisorLiability} مم فرق حجم القواطع`,
            requiresCalibration: true,
            source: 'manual_caliper_cast',
            referenceCitation: nanceHuckabaRef.citation,
            formulaVersion: ORTHO_FORMULA_VERSION,
          }
        : null,
    ];

    const metrics = candidateMetrics.filter((x): x is AnalysisMetric => x !== null);
    if (metrics.length === 0) {
      setSaveError(
        tr(
          lang,
          'لا يمكن حفظ تحليل إطباق مختلط فارغ أو ناقص المدخلات الأساسية — أدخل القواطع الأربع الدائمة والمسافة المتاحة أو قياسات هوكابا المعايرة أولاً.',
          'Cannot save an empty or incomplete mixed-dentition analysis — enter the 4 permanent lower incisors and available space or calibrated Huckaba inputs first.',
        ),
      );
      return;
    }

    setSaveError('');
    const version = patient.analyses.filter((a) => a.analysisType === 'mixed_dentition').length + 1;
    const nowIso = new Date().toISOString();
    const shouldApprove = canApproveMeasurements && mixedSuite.dentitionGuardValid;
    const newAnalysis: MeasurementAnalysis = {
      id: `ana-mixed-${Date.now()}`,
      version,
      stage,
      analysisType: 'mixed_dentition',
      dentitionType: 'mixed',
      templateName: tr(
        lang,
        `تحاليل الأسنان المختلطة الكاملة (مويرز ${mixedInput.moyersConfidence}% / تاناكا-جونستون / هوكابا / هيكسون-أولدفادر / ستالي-كيربر / نانس)`,
        `Complete Mixed Dentition Analyses (Moyers ${mixedInput.moyersConfidence}%, Tanaka-Johnston, Huckaba, Hixon-Oldfather, Staley-Kerber, Nance)`,
      ),
      normSource: `Moyers (1988, ${mixedInput.moyersConfidence}%), Tanaka & Johnston (1974), Huckaba (1964), Hixon & Oldfather, Staley & Kerber, Nance`,
      calibrationValid: true,
      calibrationSource: tr(lang, 'إدخال يدوي + تصحيح هوكابا للأشعة (mm)', 'Manual Cast & Huckaba Radiographic Correction (mm)'),
      measurementSource: 'manual_caliper_cast',
      unitSystem: 'metric_mm_deg',
      formulaVersion: ORTHO_FORMULA_VERSION,
      isExamplePreview: false,
      landmarks: {},
      mixedDentitionData: {
        sex: mixedInput.sex,
        moyersConfidence: mixedInput.moyersConfidence,
        spaceMode: mixedInput.spaceMode,
        archPerimeterU: mixedInput.archPerimeterU ?? null,
        archPerimeterL: mixedInput.archPerimeterL ?? null,
        canineSource: mixedInput.canineSource,
        w12: mixedInput.w12 ?? null,
        w11: mixedInput.w11 ?? null,
        w21: mixedInput.w21 ?? null,
        w22: mixedInput.w22 ?? null,
        w42: mixedInput.w42 ?? null,
        w41: mixedInput.w41 ?? null,
        w31: mixedInput.w31 ?? null,
        w32: mixedInput.w32 ?? null,
        primaryUpperIncisorsSum: mixedInput.primaryUpperIncisorsSum ?? null,
        primaryLowerIncisorsSum: mixedInput.primaryLowerIncisorsSum ?? null,
        spaceUR: mixedInput.spaceUR ?? null,
        spaceUL: mixedInput.spaceUL ?? null,
        spaceLR: mixedInput.spaceLR ?? null,
        spaceLL: mixedInput.spaceLL ?? null,
        primaryCdeUR: mixedInput.primaryCdeUR ?? null,
        primaryCdeUL: mixedInput.primaryCdeUL ?? null,
        primaryCdeLR: mixedInput.primaryCdeLR ?? null,
        primaryCdeLL: mixedInput.primaryCdeLL ?? null,
        castRefToothUR: mixedInput.castRefToothUR ?? null,
        castRefToothUL: mixedInput.castRefToothUL ?? null,
        castRefToothLR: mixedInput.castRefToothLR ?? null,
        castRefToothLL: mixedInput.castRefToothLL ?? null,
        xrayRefToothUR: mixedInput.xrayRefToothUR ?? null,
        xrayRefToothUL: mixedInput.xrayRefToothUL ?? null,
        xrayRefToothLR: mixedInput.xrayRefToothLR ?? null,
        xrayRefToothLL: mixedInput.xrayRefToothLL ?? null,
        xrayCanineUR: mixedInput.xrayCanineUR ?? null,
        xrayCanineUL: mixedInput.xrayCanineUL ?? null,
        xrayCanineLR: mixedInput.xrayCanineLR ?? null,
        xrayCanineLL: mixedInput.xrayCanineLL ?? null,
        xrayPmUR: mixedInput.xrayPmUR ?? null,
        xrayPmUL: mixedInput.xrayPmUL ?? null,
        xrayPmLR: mixedInput.xrayPmLR ?? null,
        xrayPmLL: mixedInput.xrayPmLL ?? null,
        xrayMagFactor: mixedInput.xrayMagFactor ?? null,
        intercanineU: mixedInput.intercanineU ?? null,
        intercanineL: mixedInput.intercanineL ?? null,
        intermolarU: mixedInput.intermolarU ?? null,
        intermolarL: mixedInput.intermolarL ?? null,
        overjet: mixedInput.overjet ?? null,
        overbite: mixedInput.overbite ?? null,
      },
      metrics,
      examiner: actorName,
      createdAt: nowIso,
      scientificSource: `${moyersRef.citation} | ${tjRef.citation} | ${nanceHuckabaRef.citation}`,
      approvalStatus: shouldApprove ? 'approved' : 'draft',
      approvedVersion: shouldApprove ? version : undefined,
      approvedBy: shouldApprove ? actorName : undefined,
      approvedByUserId: shouldApprove ? actorUserId : undefined,
      approvedAt: shouldApprove ? nowIso : undefined,
    };

    onChange(
      { ...patient, analyses: [newAnalysis, ...patient.analyses] },
      {
        ar: `حفظ حزمة تحاليل الأسنان المختلطة + هوكابا (${stage})`,
        en: `Saved Complete Mixed Dentition & Huckaba Analyses (${stage})`,
      },
    );
  };

  const handleSaveManualCeph = () => {
    if (isExampleMode) {
      setSaveError(
        tr(
          lang,
          'وضع المثال التعليمي مفعّل حاليًا — لا يمكن حفظ المثال في سجل المريض.',
          'Educational Example preview is active — cannot save example data into clinical records.',
        ),
      );
      return;
    }
    const cephRef = CLINICAL_ANALYSIS_REFERENCES.cephalometrics_multi_school;
    const metrics: AnalysisMetric[] = MANUAL_CEPH_FIELDS.map((f) => {
      const raw = manualCephValues[f.key];
      const val = raw !== undefined && raw.trim() !== '' && !Number.isNaN(Number(raw)) ? Number(raw) : null;
      let interp = 'غير مدخل';
      if (val !== null) {
        interp = val > f.maxNorm ? f.highInterp : val < f.minNorm ? f.lowInterp : 'ضمن المعدل الطبيعي';
      }
      return {
        key: f.key,
        labelAr: f.labelAr,
        labelEn: f.labelEn,
        value: val,
        unit: f.unit,
        normRange: f.normRange,
        formulaDesc: tr(lang, 'إدخال يدوي مباشر من تقرير الأشعة (مسودة غير معتمدة)', 'Manual Cephalometric Printout Entry (Unapproved Draft)'),
        interpretation: interp,
        requiresCalibration: f.unit === 'mm',
        source: 'manual_printout_entry',
        referenceCitation: cephRef.citation,
        formulaVersion: ORTHO_FORMULA_VERSION,
        limitationsAr: cephRef.limitationsAr,
      };
    });

    if (!metrics.some((m) => m.value !== null)) {
      setSaveError(
        tr(
          lang,
          'أدخل قياسًا سيفالومتريًا واحدًا على الأقل قبل حفظ المسودة اليدوية.',
          'Enter at least one cephalometric value before saving a manual draft.',
        ),
      );
      return;
    }

    setSaveError('');
    const version = patient.analyses.filter((a) => a.analysisType === 'cephalometric').length + 1;
    // Manual printout entry has 0 traced landmarks; strictly draft and NEVER eligible for official ceph approval
    const newAnalysis: MeasurementAnalysis = {
      id: `ana-ceph-man-${Date.now()}`,
      version,
      stage,
      analysisType: 'cephalometric',
      analysisSystem: 'manual',
      isManualEntry: true,
      isExamplePreview: false,
      templateName: tr(lang, 'إدخال قياسات السيفالومتري اليدوي (مسودة غير معتمدة)', 'Manual Cephalometric Measurements (Unapproved Draft)'),
      normSource: 'Steiner / Tweed / Ricketts (Manual Entry Draft)',
      calibrationValid: false,
      calibrationSource: tr(lang, 'إدخال رقمي يدوي (بدون تتبع نقاط معاير)', 'Direct Manual Value Entry (Untraced)'),
      measurementSource: 'manual_printout_entry',
      unitSystem: 'metric_mm_deg',
      formulaVersion: ORTHO_FORMULA_VERSION,
      landmarkCount: 0,
      landmarks: {},
      metrics,
      examiner: actorName,
      createdAt: new Date().toISOString(),
      scientificSource: `${cephRef.citation} (Manual Printout Draft)`,
      approvalStatus: 'draft',
      approvedBy: undefined,
      approvedAt: undefined,
    };
    onChange(
      { ...patient, analyses: [newAnalysis, ...patient.analyses] },
      { ar: `حفظ مسودة قياسات السيفالومتري اليدوية ${stage} (v${version})`, en: `Saved Manual Ceph Draft ${stage} (v${version})` },
    );
  };

  const handleSaveScannerSuite = (items: ScannerMeasurementItem[], label: string) => {
    if (isExampleMode || items.length === 0) return;
    const version = patient.analyses.filter((a) => a.analysisType === 'model3d_mesh').length + 1;
    const nowIso = new Date().toISOString();
    const newAnalysis: MeasurementAnalysis = {
      id: `ana-scan-${Date.now()}`,
      version,
      stage,
      analysisType: 'model3d_mesh',
      templateName: label,
      normSource: '1:1 Intraoral 3D Scanner Coordinates (STL/OBJ mm)',
      linkedMediaId: default3dMedia?.id,
      calibrationValid: true,
      calibrationSource: '3D Scanner Mesh (1:1 mm)',
      measurementSource: 'scanner_3d_mesh',
      unitSystem: 'metric_mm_deg',
      formulaVersion: ORTHO_FORMULA_VERSION,
      isExamplePreview: false,
      landmarks: {},
      scannerMetrics: items.map((it) => ({
        key: it.kind.toUpperCase(),
        labelAr: it.labelAr,
        labelEn: it.labelEn,
        value: it.valueMm,
        unit: 'mm',
      })),
      metrics: items.map((it, idx) => ({
        key: `SCAN_${it.kind.toUpperCase()}_${idx + 1}`,
        labelAr: it.labelAr,
        labelEn: it.labelEn,
        value: it.valueMm,
        unit: 'mm',
        normRange: 'قياس مسح 3D مباشر',
        formulaDesc: 'Euclidean 3D Distance on Intraoral Mesh',
        interpretation: `${it.valueMm} mm`,
        requiresCalibration: true,
        source: 'scanner_3d_mesh',
        formulaVersion: ORTHO_FORMULA_VERSION,
      })),
      examiner: actorName,
      createdAt: nowIso,
      scientificSource: '1:1 Intraoral 3D Scanner Coordinates (STL/OBJ mm)',
      approvalStatus: canApproveMeasurements ? 'approved' : 'draft',
      approvedVersion: canApproveMeasurements ? version : undefined,
      approvedBy: canApproveMeasurements ? actorName : undefined,
      approvedByUserId: canApproveMeasurements ? actorUserId : undefined,
      approvedAt: canApproveMeasurements ? nowIso : undefined,
    };
    onChange(
      { ...patient, analyses: [newAnalysis, ...patient.analyses] },
      { ar: `حفظ قياسات الماسح الضوئي 3D (${stage})`, en: `Saved 3D Scanner Measurements (${stage})` },
    );
  };

  const upperTeeth = ['16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26'];
  const lowerTeeth = ['46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36'];
  const cephHistory = patient.analyses.filter((a) => a.analysisType === 'cephalometric');

  const navItems: Array<{ id: AnalysisSubMode; permKey: OrthoPermissionKey; ar: string; en: string; icon: React.ReactNode }> = [
    {
      id: 'manual',
      permKey: 'ortho.tab.cast_analysis',
      ar: 'القياسات اليدوية وبولتون',
      en: 'Manual Cast & Ceph',
      icon: <ClipboardEdit className="w-3.5 h-3.5" />,
    },
    {
      id: 'ceph',
      permKey: 'ortho.tab.ceph',
      ar: 'رسم السيفالومتري',
      en: 'Ceph Tracing Studio',
      icon: <Crosshair className="w-3.5 h-3.5" />,
    },
    {
      id: 'photo',
      permKey: 'ortho.tab.photos',
      ar: 'تحليل الصور السريرية',
      en: 'Photo Analysis',
      icon: <Camera className="w-3.5 h-3.5" />,
    },
    {
      id: 'scanner',
      permKey: 'ortho.tab.models3d',
      ar: 'الماسح الضوئي 3D وبولتون',
      en: '3D Scanner & Bolton',
      icon: <FileBox className="w-3.5 h-3.5" />,
    },
    {
      id: 'cbct',
      permKey: 'ortho.tab.ceph',
      ar: 'السي بي سي تي (CBCT)',
      en: 'CBCT 3D MPR',
      icon: <Scan className="w-3.5 h-3.5" />,
    },
    {
      id: 'compare',
      permKey: 'ortho.tab.analysis',
      ar: 'المقارنة والسجل',
      en: 'Compare & History',
      icon: <Table className="w-3.5 h-3.5" />,
    },
  ];

  const allowedNavItems = navItems.filter((item) => hasPerm(item.permKey, true));

  useEffect(() => {
    if (allowedNavItems.length > 0 && !allowedNavItems.some((item) => item.id === subMode)) {
      setSubMode(allowedNavItems[0].id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orthoPerms, subMode]);

  return (
    <div className="space-y-5">
      {/* Unified Aqlan Studio Navigation Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-navy-200 rounded-xl p-2">
        <div className="flex flex-wrap items-center gap-1">
          {allowedNavItems.map((item) => {
            const active = subMode === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSubMode(item.id)}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-navy-900 text-white shadow-sm'
                    : 'text-navy-600 hover:bg-navy-50 hover:text-navy-900'
                }`}
              >
                <span className={active ? 'text-brand-orange' : 'text-navy-400'}>{item.icon}</span>
                <span>{lang === 'ar' ? item.ar : item.en}</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 text-xs px-2">
          <span className="text-navy-500 font-medium">{tr(lang, 'المرحلة:', 'Stage:')}</span>
          <select
            value={stage}
            onChange={(e) => setStage(e.target.value as RecordStage)}
            className="px-2.5 py-1.5 border border-navy-200 rounded-lg bg-navy-50 font-mono text-xs font-semibold text-navy-900"
          >
            <option value="T0">T0</option>
            <option value="T1">T1</option>
            <option value="T2">T2</option>
            <option value="T3">T3</option>
          </select>
        </div>
      </div>

      {/* 0. Scientific Manual Diagnostic Workstation */}
      {subMode === 'manual' && (
        <div className="space-y-4">
          {/* Zone 1: Unified Clinical Control Ribbon */}
          <div className="bg-navy-900 text-white rounded-xl border border-navy-800 px-4 py-3 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2 text-xs text-navy-300 font-mono tabular-nums">
                <span>STAGE {stage}</span>
                <span>·</span>
                <span>{tr(lang, 'مختبر القياسات اليدوية المعايرة', 'CALIBRATED MANUAL BIOMETRICS LAB')}</span>
                <span>·</span>
                <span>mm / deg</span>
              </div>
              <h3 className="text-sm font-bold text-white">
                {tr(
                  lang,
                  'نظام التحليل التقويمي اليدوي (القوالب الجبسية · الأسنان المختلطة · السيفالومتري الرقمي)',
                  'Manual Orthodontic Biometrics Suite (Permanent Casts · Mixed Dentition · Cephalometrics)',
                )}
              </h3>
            </div>

            {/* Dentition Stage Guard + 3-Protocol Segmented Selector */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5 bg-navy-950/80 px-2.5 py-1 rounded-lg border border-navy-700 text-xs">
                <span className="text-navy-300">{tr(lang, 'مرحلة الإطباق:', 'Dentition:')}</span>
                {(['permanent', 'mixed'] as const).map((ds) => (
                  <button
                    key={ds}
                    type="button"
                    onClick={() => setDentitionStage(ds)}
                    className={`px-2 py-1 rounded text-[11px] font-semibold transition-colors ${
                      dentitionStage === ds
                        ? 'bg-brand-blue text-white'
                        : 'text-navy-300 hover:bg-navy-800 hover:text-white'
                    }`}
                  >
                    {ds === 'permanent' ? tr(lang, 'دائم', 'Permanent') : tr(lang, 'مختلط', 'Mixed')}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-1 bg-navy-950/80 p-1 rounded-lg border border-navy-700">
                {(
                  [
                    {
                      id: 'permanent',
                      code: '01',
                      ar: 'الأسنان الدائمة (8 تحاليل)',
                      en: 'Permanent Cast (8)',
                    },
                    {
                      id: 'mixed',
                      code: '02',
                      ar: 'الأسنان المختلطة (7 تحاليل)',
                      en: 'Mixed Dentition (7)',
                    },
                    {
                      id: 'ceph',
                      code: '03',
                      ar: 'السيفالومتري اليدوي (16 قياساً)',
                      en: 'Manual Ceph (16)',
                    },
                  ] as const
                ).map((tab) => {
                  const active = manualLabView === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setManualLabView(tab.id)}
                      className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors flex items-center gap-1.5 ${
                        active
                          ? 'bg-brand-orange text-navy-950 font-bold'
                          : 'text-navy-200 hover:bg-navy-800 hover:text-white'
                      }`}
                    >
                      <span className={`font-mono text-[11px] ${active ? 'text-navy-950/70' : 'text-navy-400'}`}>
                        {tab.code}
                      </span>
                      <span>{lang === 'ar' ? tab.ar : tab.en}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* ================================================================= */}
          {/* PROTOCOL 01: PERMANENT DENTITION SPLIT WORKSTATION (8 ANALYSES)    */}
          {/* ================================================================= */}
          {manualLabView === 'permanent' && (
            <div className="space-y-4">
              {permSuite.dentitionGuardWarningAr && (
                <div className="px-4 py-2.5 bg-amber-50 border border-amber-300 rounded-xl flex items-center gap-2 text-xs text-amber-950">
                  <AlertTriangle className="w-4 h-4 text-brand-orange shrink-0" />
                  <span>{lang === 'ar' ? permSuite.dentitionGuardWarningAr : permSuite.dentitionGuardWarningEn}</span>
                </div>
              )}
              {/* Protocol Action Strip */}
              <div className="bg-white border border-navy-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs text-navy-600">
                  <span className="font-bold text-navy-900">
                    {tr(lang, 'بروتوكول الأسنان الدائمة الكامل', 'Permanent Dentition Protocol')}
                  </span>
                  <span className="mx-2 text-navy-300">·</span>
                  <span>
                    {tr(
                      lang,
                      'بولتون · كاري · بونت · ليندر-هارث · كوركهاوس · آشلي-هاو · ليتل · بيك وبيك',
                      'Bolton · Carey · Pont · Linder-Harth · Korkhaus · Ashley-Howe · Little · Peck & Peck',
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={!permSuite.dentitionGuardValid}
                  onClick={() => handleSaveBolton(true)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-navy-900 hover:bg-navy-800 disabled:opacity-45 text-white text-xs font-semibold rounded-lg transition-colors"
                >
                  <Save className="w-3.5 h-3.5 text-brand-orange" />
                  <span>{tr(lang, 'حفظ حزمة الأسنان الدائمة (8 تحاليل)', 'Save Permanent Analyses')}</span>
                </button>
              </div>

              {/* Asymmetric 2-Column Split Console: Input Protocol vs Live Empirical Report */}
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
                {/* LEFT/START COLUMN: Calibrated Input Parameter Sheet */}
                <div className="xl:col-span-6 bg-white border border-navy-200 rounded-xl divide-y divide-navy-200 overflow-hidden">
                  {/* Step 01: Mesiodistal Odontogram Matrix */}
                  <div className="p-4 space-y-4">
                    <div className="flex items-center justify-between">
                      <div>
                        <span className="text-[11px] font-mono font-bold text-brand-blue">01 / ODONTOGRAM</span>
                        <h4 className="text-xs font-bold text-navy-900 mt-0.5">
                          {tr(lang, 'مصفوفة العرض الأنسي الوحشي للأسنان الدائمة (mm)', 'Mesiodistal Tooth Width Matrix (mm)')}
                        </h4>
                      </div>
                      <span className="text-[11px] font-mono tabular-nums text-navy-500">
                        SI(12–22) = <strong className="text-navy-900">{permSuite.siUpper}</strong> mm
                      </span>
                    </div>

                    {/* Upper Arch Matrix */}
                    <div className="border border-navy-200 rounded-lg overflow-hidden">
                      <div className="bg-navy-50 px-3 py-2 border-b border-navy-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-navy-900">{tr(lang, 'القوس العلوي (16–26)', 'Maxillary Arch (16–26)')}</span>
                          <span className="text-[11px] font-mono tabular-nums text-navy-500">
                            U6={boltonStats.u6 ?? '—'} · U10(5–5)={boltonStats.u10 ?? '—'} · U12={boltonStats.u12 ?? '—'} mm
                          </span>
                        </div>
                        <label className="flex items-center gap-1.5 text-[11px] text-navy-700">
                          <span>{tr(lang, 'المساحة المتاحة (6M–6M):', 'Avail. Space (6M–6M):')}</span>
                          <input
                            type="number"
                            step="0.5"
                            placeholder="—"
                            value={spaceUStr}
                            onChange={(e) => setSpaceUStr(e.target.value)}
                            className="w-16 px-1.5 py-0.5 border border-navy-300 rounded font-mono tabular-nums text-xs text-center bg-white font-semibold text-navy-900"
                          />
                          <span className="text-navy-400 font-mono">mm</span>
                        </label>
                      </div>
                      <div className="grid grid-cols-6 sm:grid-cols-12 divide-x divide-navy-100 bg-white" dir="ltr">
                        {upperTeeth.map((fdi) => (
                          <label
                            key={fdi}
                            className={`p-1.5 text-center block ${
                              ['13', '12', '11', '21', '22', '23'].includes(fdi) ? 'bg-navy-50/40' : ''
                            }`}
                          >
                            <span className="block text-[10px] font-mono text-navy-500 mb-1">{fdi}</span>
                            <input
                              type="number"
                              step="0.1"
                              placeholder="—"
                              value={toothWidths[fdi] ?? ''}
                              onChange={(e) => {
                                const raw = e.target.value.trim();
                                const next = { ...toothWidths };
                                if (raw === '') {
                                  delete next[fdi];
                                } else {
                                  const num = Number(raw);
                                  if (Number.isFinite(num) && num > 0) next[fdi] = num;
                                  else delete next[fdi];
                                }
                                setToothWidths(next);
                              }}
                              className="w-full py-1 text-[11px] text-center font-mono tabular-nums border border-navy-200 rounded bg-white text-navy-900 focus:border-brand-blue focus:outline-none"
                            />
                          </label>
                        ))}
                      </div>
                    </div>

                    {/* Lower Arch Matrix */}
                    <div className="border border-navy-200 rounded-lg overflow-hidden">
                      <div className="bg-navy-50 px-3 py-2 border-b border-navy-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-navy-900">{tr(lang, 'القوس السفلي (46–36)', 'Mandibular Arch (46–36)')}</span>
                          <span className="text-[11px] font-mono tabular-nums text-navy-500">
                            L6={boltonStats.l6 ?? '—'} · L10(5–5)={boltonStats.l10 ?? '—'} · L12={boltonStats.l12 ?? '—'} mm
                          </span>
                        </div>
                        <label className="flex items-center gap-1.5 text-[11px] text-navy-700">
                          <span>{tr(lang, 'المساحة المتاحة (6M–6M):', 'Avail. Space (6M–6M):')}</span>
                          <input
                            type="number"
                            step="0.5"
                            placeholder="—"
                            value={spaceLStr}
                            onChange={(e) => setSpaceLStr(e.target.value)}
                            className="w-16 px-1.5 py-0.5 border border-navy-300 rounded font-mono tabular-nums text-xs text-center bg-white font-semibold text-navy-900"
                          />
                          <span className="text-navy-400 font-mono">mm</span>
                        </label>
                      </div>
                      <div className="grid grid-cols-6 sm:grid-cols-12 divide-x divide-navy-100 bg-white" dir="ltr">
                        {lowerTeeth.map((fdi) => (
                          <label
                            key={fdi}
                            className={`p-1.5 text-center block ${
                              ['43', '42', '41', '31', '32', '33'].includes(fdi) ? 'bg-navy-50/40' : ''
                            }`}
                          >
                            <span className="block text-[10px] font-mono text-navy-500 mb-1">{fdi}</span>
                            <input
                              type="number"
                              step="0.1"
                              placeholder="—"
                              value={toothWidths[fdi] ?? ''}
                              onChange={(e) => {
                                const raw = e.target.value.trim();
                                const next = { ...toothWidths };
                                if (raw === '') {
                                  delete next[fdi];
                                } else {
                                  const num = Number(raw);
                                  if (Number.isFinite(num) && num > 0) next[fdi] = num;
                                  else delete next[fdi];
                                }
                                setToothWidths(next);
                              }}
                              className="w-full py-1 text-[11px] text-center font-mono tabular-nums border border-navy-200 rounded bg-white text-navy-900 focus:border-brand-blue focus:outline-none"
                            />
                          </label>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Step 02: Cast Caliper Transverse, Sagittal & Basal Table */}
                  <div className="p-4 space-y-3">
                    <div>
                      <span className="text-[11px] font-mono font-bold text-brand-blue">02 / ARCH & BASAL CALIPER</span>
                      <h4 className="text-xs font-bold text-navy-900 mt-0.5">
                        {tr(lang, 'قياسات الفرجار المستعرضة والقاعدية والإطباقية على القالب', 'Transverse, Sagittal & Basal Cast Dimensions')}
                      </h4>
                    </div>

                    <div className="border border-navy-200 rounded-lg overflow-hidden">
                      <table className="w-full text-xs">
                        <thead className="bg-navy-50 border-b border-navy-200 text-navy-600">
                          <tr>
                            <th className="py-2 px-3 text-start font-semibold">{tr(lang, 'البعد التشريحي', 'Anatomical Dimension')}</th>
                            <th className="py-2 px-3 text-start font-semibold hidden sm:table-cell">{tr(lang, 'النقاط المرجعية', 'Reference Landmarks')}</th>
                            <th className="py-2 px-3 text-end font-semibold">{tr(lang, 'القيمة (mm)', 'Value (mm)')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-navy-100">
                          {(
                            [
                              ['intercanineU', 'عرض بين الأنياب العلوي (3-3 U)', 'Upper 3-3 Width', 'Cusp tips 13–23'],
                              ['intercanineL', 'عرض بين الأنياب السفلي (3-3 L)', 'Lower 3-3 Width', 'Cusp tips 43–33'],
                              ['interpremolarU', 'عرض الضواحك العلوي (4-4 Pont)', 'Upper 4-4 (Pont)', 'Distal pit 14–24'],
                              ['premolarDiameterPmdU', 'عرض الضواحك (Ashley-Howe PMD)', 'Ashley-Howe PMD', 'Buccal cusp tips 14–24'],
                              ['intermolarU', 'عرض الأضراس العلوي (6-6 Pont)', 'Upper 6-6 (Pont)', 'Mesial pit 16–26'],
                              ['intermolarL', 'عرض الأضراس السفلي (6-6 L)', 'Lower 6-6 Width', 'Central fossa 46–36'],
                              ['anteriorArchLenU', 'طول القوس الأمامي Lu (Korkhaus)', 'Korkhaus Length Lu', '11/21 labial ⊥ 4-4 line'],
                              ['premolarBasalWidthU', 'عرض القاعدة الذروية (Ashley-Howe)', 'Ashley-Howe PMBAW', 'Canine fossa above 14–24'],
                              ['curveOfSpee', 'عمق قوس سبي (Carey / Spee)', 'Curve of Spee', 'Max cusp-to-plane depth'],
                              ['overjet', 'التراكب الأفقي (Overjet)', 'Overjet', 'Labial U1 – Labial L1'],
                              ['overbite', 'التراكب العمودي (Overbite)', 'Overbite', 'Vertical overlap U1/L1'],
                            ] as const
                          ).map(([key, ar, en, landmark]) => (
                            <tr key={key} className="hover:bg-navy-50/40">
                              <td className="py-1.5 px-3 font-medium text-navy-900">{lang === 'ar' ? ar : en}</td>
                              <td className="py-1.5 px-3 text-[11px] font-mono text-navy-400 hidden sm:table-cell">{landmark}</td>
                              <td className="py-1.5 px-3 text-end">
                                <div className="inline-flex items-center gap-1.5">
                                  <input
                                    type="number"
                                    step="0.5"
                                    value={manualCast[key]}
                                    onChange={(e) => setManualCast((prev) => ({ ...prev, [key]: e.target.value }))}
                                    className="w-20 px-2 py-1 border border-navy-200 rounded font-mono tabular-nums text-xs text-center bg-white text-navy-900 focus:border-brand-blue focus:outline-none"
                                  />
                                  <span className="text-[10px] font-mono text-navy-400">mm</span>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Step 03: Little's 5 Contacts + Peck & Peck FL */}
                  <div className="p-4 space-y-4">
                    <div>
                      <span className="text-[11px] font-mono font-bold text-brand-blue">03 / ANTERIOR IRREGULARITY & CROWN SHAPE</span>
                      <h4 className="text-xs font-bold text-navy-900 mt-0.5">
                        {tr(lang, 'إزاحة نقاط التماس (Little) والسماكة الدهليزية-اللسانية (Peck & Peck)', "Little's Contacts & Peck & Peck Faciolingual Widths")}
                      </h4>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="border border-navy-200 rounded-lg p-3 space-y-2 bg-navy-50/30">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-navy-900">{tr(lang, 'نقاط تماس ليتل (5)', "Little's 5 Contacts")}</span>
                          <span className="font-mono tabular-nums font-bold text-brand-orange">{permSuite.littleSum} mm</span>
                        </div>
                        <div className="grid grid-cols-5 gap-1.5" dir="ltr">
                          {(
                            [
                              ['little1', '43-42'],
                              ['little2', '42-41'],
                              ['little3', '41-31'],
                              ['little4', '31-32'],
                              ['little5', '32-33'],
                            ] as const
                          ).map(([k, lbl]) => (
                            <label key={k} className="text-center">
                              <span className="block text-[10px] font-mono text-navy-500 mb-0.5">{lbl}</span>
                              <input
                                type="number"
                                step="0.1"
                                min="0"
                                value={manualCast[k]}
                                onChange={(e) => setManualCast((p) => ({ ...p, [k]: e.target.value }))}
                                className="w-full py-1 border border-navy-200 rounded text-[11px] text-center font-mono tabular-nums bg-white"
                              />
                            </label>
                          ))}
                        </div>
                      </div>

                      <div className="border border-navy-200 rounded-lg p-3 space-y-2 bg-navy-50/30">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-navy-900">{tr(lang, 'سماكة بيك FL (42–32)', 'Peck & Peck FL Widths')}</span>
                          <span className="text-[10px] font-mono text-navy-500">C: 88–92% | L: 90–95%</span>
                        </div>
                        <div className="grid grid-cols-4 gap-1.5" dir="ltr">
                          {(
                            [
                              ['fl42', '42', permSuite.peck42],
                              ['fl41', '41', permSuite.peck41],
                              ['fl31', '31', permSuite.peck31],
                              ['fl32', '32', permSuite.peck32],
                            ] as const
                          ).map(([k, fdi, ratio]) => (
                            <label key={k} className="text-center">
                              <span className="block text-[10px] font-mono text-navy-500 mb-0.5">
                                #{fdi} · {ratio ?? '—'}%
                              </span>
                              <input
                                type="number"
                                step="0.1"
                                min="3"
                                value={manualCast[k]}
                                onChange={(e) => setManualCast((p) => ({ ...p, [k]: e.target.value }))}
                                className="w-full py-1 border border-navy-200 rounded text-[11px] text-center font-mono tabular-nums bg-white"
                              />
                            </label>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* RIGHT/END COLUMN: Empirical 8-Analysis Diagnostic Report */}
                <div className="xl:col-span-6 bg-white border border-navy-200 rounded-xl overflow-hidden">
                  <div className="px-4 py-3 bg-navy-50 border-b border-navy-200 flex items-center justify-between">
                    <div>
                      <span className="text-[11px] font-mono font-bold text-navy-500">DIAGNOSTIC OUTPUT</span>
                      <h4 className="text-xs font-bold text-navy-900">
                        {tr(lang, 'التقرير التحليلي الفوري للأسنان الدائمة (8 مؤشرات سريرية)', 'Live Permanent Dentition Diagnostic Matrix (8 Analyses)')}
                      </h4>
                    </div>
                    <span className="text-[11px] font-mono text-navy-500">n = 8</span>
                  </div>

                  {/* Top 4 Telemetry Cells */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 divide-x divide-y sm:divide-y-0 divide-navy-200 border-b border-navy-200">
                    <div className="p-3">
                      <span className="block text-[10px] font-mono text-navy-500 uppercase">Bolton Ant (6)</span>
                      <div className="mt-1 flex items-baseline gap-1">
                        <span className="text-xl font-bold font-mono tabular-nums text-navy-900">
                          {boltonStats.anteriorRatio ?? '—'}
                        </span>
                        <span className="text-xs font-mono text-navy-400">%</span>
                      </div>
                      <span className="text-[11px] text-navy-600 block mt-0.5">
                        {boltonStats.anteriorExcessArch === 'lower'
                          ? tr(lang, `زيادة سفلية ${boltonStats.anteriorExcess} مم`, `Mand +${boltonStats.anteriorExcess}mm`)
                          : tr(lang, `زيادة علوية ${boltonStats.anteriorExcess} مم`, `Max +${boltonStats.anteriorExcess}mm`)}
                      </span>
                    </div>

                    <div className="p-3">
                      <span className="block text-[10px] font-mono text-navy-500 uppercase">Bolton All (12)</span>
                      <div className="mt-1 flex items-baseline gap-1">
                        <span className="text-xl font-bold font-mono tabular-nums text-navy-900">
                          {boltonStats.overallRatio ?? '—'}
                        </span>
                        <span className="text-xs font-mono text-navy-400">%</span>
                      </div>
                      <span className="text-[11px] text-navy-600 block mt-0.5">
                        {boltonStats.overallExcessArch === 'lower'
                          ? tr(lang, `زيادة سفلية ${boltonStats.overallExcess} مم`, `Mand +${boltonStats.overallExcess}mm`)
                          : tr(lang, `زيادة علوية ${boltonStats.overallExcess} مم`, `Max +${boltonStats.overallExcess}mm`)}
                      </span>
                    </div>

                    <div className="p-3">
                      <span className="block text-[10px] font-mono text-navy-500 uppercase">Carey Net (L)</span>
                      <div className="mt-1 flex items-baseline gap-1">
                        <span
                          className={`text-xl font-bold font-mono tabular-nums ${
                            permSuite.careyNetLower === null
                              ? 'text-navy-400'
                              : permSuite.careyNetLower < -1
                              ? 'text-rose-700'
                              : permSuite.careyNetLower < 0
                              ? 'text-amber-700'
                              : 'text-emerald-700'
                          }`}
                        >
                          {permSuite.careyNetLower === null
                            ? '—'
                            : permSuite.careyNetLower > 0
                            ? `+${permSuite.careyNetLower}`
                            : permSuite.careyNetLower}
                        </span>
                        <span className="text-xs font-mono text-navy-400">mm</span>
                      </div>
                      <span className="text-[11px] text-navy-500 block mt-0.5">
                        U(5–5):{' '}
                        {boltonStats.upperDiscrepancy === null
                          ? '—'
                          : boltonStats.upperDiscrepancy > 0
                          ? `+${boltonStats.upperDiscrepancy}`
                          : boltonStats.upperDiscrepancy}{' '}
                        mm
                      </span>
                    </div>

                    <div className="p-3">
                      <span className="block text-[10px] font-mono text-navy-500 uppercase">Little&apos;s Index</span>
                      <div className="mt-1 flex items-baseline gap-1">
                        <span
                          className={`text-xl font-bold font-mono tabular-nums ${
                            permSuite.littleSum === null
                              ? 'text-navy-400'
                              : permSuite.littleSum > 6
                              ? 'text-rose-700'
                              : permSuite.littleSum > 3
                              ? 'text-amber-700'
                              : 'text-emerald-700'
                          }`}
                        >
                          {permSuite.littleSum ?? '—'}
                        </span>
                        <span className="text-xs font-mono text-navy-400">mm</span>
                      </div>
                      <span className="text-[11px] text-navy-500 block mt-0.5 truncate">{permSuite.littleSeverity}</span>
                    </div>
                  </div>

                  {/* Structured 8-Row Clinical Analysis Table */}
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-navy-50/70 border-b border-navy-200 text-navy-600">
                        <tr>
                          <th className="py-2 px-3 text-start font-semibold">{tr(lang, '# التحليل والمعادلة', '# Analysis & Formula')}</th>
                          <th className="py-2 px-3 text-end font-semibold">{tr(lang, 'المقاس', 'Measured')}</th>
                          <th className="py-2 px-3 text-end font-semibold">{tr(lang, 'المثالي', 'Norm / Ideal')}</th>
                          <th className="py-2 px-3 text-start font-semibold">{tr(lang, 'التفسير السريري', 'Clinical Finding')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-navy-100">
                        {/* 1. Bolton Anterior */}
                        <tr>
                          <td className="py-2.5 px-3">
                            <span className="font-bold text-navy-900">01. Bolton Anterior (6)</span>
                            <span className="block text-[10px] font-mono text-navy-400">L6 ({boltonStats.l6 ?? '—'}) / U6 ({boltonStats.u6 ?? '—'}) × 100</span>
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums font-bold text-navy-900">
                            {boltonStats.anteriorRatio !== null ? `${boltonStats.anteriorRatio}%` : '—'}
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums text-navy-500">77.2 ± 1.65%</td>
                          <td className="py-2.5 px-3">
                            {boltonStats.anteriorRatio === null ? (
                              <span className="text-navy-400">{tr(lang, 'القياسات الأمامية الـ12 مطلوبة', 'All 12 anterior widths required')}</span>
                            ) : Math.abs(boltonStats.anteriorRatio - 77.2) <= 1.65 ? (
                              <span className="text-emerald-700 font-medium">✓ {tr(lang, 'تناسب أمامي متوازن', 'Balanced anterior ratio')}</span>
                            ) : (
                              <span className="text-amber-700 font-medium">
                                ▲ {boltonStats.anteriorExcessArch === 'lower' ? tr(lang, 'فائض سني سفلي', 'Mand. excess') : tr(lang, 'فائض سني علوي', 'Max. excess')} ({boltonStats.anteriorExcess ?? '—'} mm)
                              </span>
                            )}
                          </td>
                        </tr>

                        {/* 2. Bolton Overall */}
                        <tr>
                          <td className="py-2.5 px-3">
                            <span className="font-bold text-navy-900">02. Bolton Overall (12)</span>
                            <span className="block text-[10px] font-mono text-navy-400">L12 ({boltonStats.l12 ?? '—'}) / U12 ({boltonStats.u12 ?? '—'}) × 100</span>
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums font-bold text-navy-900">
                            {boltonStats.overallRatio !== null ? `${boltonStats.overallRatio}%` : '—'}
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums text-navy-500">91.3 ± 1.91%</td>
                          <td className="py-2.5 px-3">
                            {boltonStats.overallRatio === null ? (
                              <span className="text-navy-400">{tr(lang, 'مقاسات الأسنان الـ24 مطلوبة', 'All 24 tooth widths required')}</span>
                            ) : Math.abs(boltonStats.overallRatio - 91.3) <= 1.91 ? (
                              <span className="text-emerald-700 font-medium">✓ {tr(lang, 'ضمن النطاق الطبيعي', 'Within norm')} ({boltonStats.overallExcess ?? 0} mm)</span>
                            ) : (
                              <span className="text-amber-700 font-medium">
                                ▲ {boltonStats.overallExcessArch === 'lower' ? tr(lang, 'زيادة سفلية كلية', 'Mandibular excess') : tr(lang, 'زيادة علوية كلية', 'Maxillary excess')} ({boltonStats.overallExcess ?? '—'} mm)
                              </span>
                            )}
                          </td>
                        </tr>

                        {/* 3. Upper Arch Perimeter & Carey Space / Spee */}
                        <tr>
                          <td className="py-2.5 px-3">
                            <span className="font-bold text-navy-900">03. Arch Perimeter &amp; Carey (5–5)</span>
                            <span className="block text-[10px] font-mono text-navy-400">U10 {boltonStats.u10 ?? '—'} · L10 {boltonStats.l10 ?? '—'} · Spee -{permSuite.speeSpaceNeeded ?? '—'}</span>
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums font-bold text-navy-900">
                            U {boltonStats.upperDiscrepancy ?? '—'} / L {permSuite.careyNetLower ?? '—'} mm
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums text-navy-500">0 ± 1.0 mm</td>
                          <td className="py-2.5 px-3 space-y-0.5">
                            <span className={`block ${boltonStats.upperDiscrepancy === null ? 'text-navy-400' : boltonStats.upperDiscrepancy < -2.5 ? 'text-rose-700 font-medium' : boltonStats.upperDiscrepancy < 0 ? 'text-amber-700 font-medium' : 'text-emerald-700 font-medium'}`}>
                              U: {permSuite.upperArchPlan}
                            </span>
                            <span className={`block ${permSuite.careyNetLower === null ? 'text-navy-400' : permSuite.careyNetLower < -2.5 ? 'text-rose-700 font-medium' : permSuite.careyNetLower < 0 ? 'text-amber-700 font-medium' : 'text-emerald-700 font-medium'}`}>
                              L: {permSuite.careyPlan}
                            </span>
                          </td>
                        </tr>

                        {/* 4. Pont's Index */}
                        <tr>
                          <td className="py-2.5 px-3">
                            <span className="font-bold text-navy-900">04. Pont&apos;s Index (4-4 / 6-6)</span>
                            <span className="block text-[10px] font-mono text-navy-400">SI×100/80 · SI×100/64 (مرجع استرشادي غير ملزم)</span>
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums font-bold text-navy-900">
                            {manualCast.interpremolarU ?? '—'} / {manualCast.intermolarU ?? '—'}
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums text-navy-500">
                            {permSuite.pontPremolarIdeal ?? '—'} / {permSuite.pontMolarIdeal ?? '—'}
                          </td>
                          <td className="py-2.5 px-3 space-y-0.5">
                            {permSuite.pontPremolarDiff === null && permSuite.pontMolarDiff === null ? (
                              <span className="block text-navy-400">{tr(lang, 'أدخل القواطع الأربع وعرض الضواحك/الأرحاء', 'Enter 4 incisors & arch widths')}</span>
                            ) : (
                              <span className={`block ${(permSuite.pontPremolarDiff ?? 0) < -1 || (permSuite.pontMolarDiff ?? 0) < -1 ? 'text-amber-700 font-medium' : 'text-emerald-700 font-medium'}`}>
                                Δ 4-4: {permSuite.pontPremolarDiff === null ? '—' : `${permSuite.pontPremolarDiff > 0 ? '+' : ''}${permSuite.pontPremolarDiff}`} · 6-6: {permSuite.pontMolarDiff === null ? '—' : `${permSuite.pontMolarDiff > 0 ? '+' : ''}${permSuite.pontMolarDiff}`} mm
                              </span>
                            )}
                            <span className="block text-[10px] text-navy-400">
                              {tr(lang, 'استرشادي سياقي فقط (حساس للتباين العرقي)', 'Contextual guidance only (population-sensitive)')}
                            </span>
                          </td>
                        </tr>

                        {/* 5. Linder-Harth Index */}
                        <tr>
                          <td className="py-2.5 px-3">
                            <span className="font-bold text-navy-900">05. Linder-Harth Index</span>
                            <span className="block text-[10px] font-mono text-navy-400">SI×100/85 · SI×100/65</span>
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums font-bold text-navy-900">
                            {manualCast.interpremolarU ?? '—'} / {manualCast.intermolarU ?? '—'}
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums text-navy-500">
                            {permSuite.linderPremolarIdeal ?? '—'} / {permSuite.linderMolarIdeal ?? '—'}
                          </td>
                          <td className="py-2.5 px-3">
                            {permSuite.linderPremolarDiff === null && permSuite.linderMolarDiff === null ? (
                              <span className="text-navy-400">{tr(lang, 'قياسات غير مكتملة', 'Incomplete measurements')}</span>
                            ) : (
                              <span className={(permSuite.linderPremolarDiff ?? 0) < -1 || (permSuite.linderMolarDiff ?? 0) < -1 ? 'text-amber-700 font-medium' : 'text-emerald-700 font-medium'}>
                                Δ 4-4: {permSuite.linderPremolarDiff === null ? '—' : `${permSuite.linderPremolarDiff > 0 ? '+' : ''}${permSuite.linderPremolarDiff}`} · 6-6: {permSuite.linderMolarDiff === null ? '—' : `${permSuite.linderMolarDiff > 0 ? '+' : ''}${permSuite.linderMolarDiff}`} mm
                              </span>
                            )}
                          </td>
                        </tr>

                        {/* 6. Korkhaus Anterior Length */}
                        <tr>
                          <td className="py-2.5 px-3">
                            <span className="font-bold text-navy-900">06. Korkhaus Ant. Length (Lu)</span>
                            <span className="block text-[10px] font-mono text-navy-400">SI × 100 / 160</span>
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums font-bold text-navy-900">
                            {manualCast.anteriorArchLenU !== null ? `${manualCast.anteriorArchLenU} mm` : '—'}
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums text-navy-500">
                            {permSuite.korkhausIdealLu !== null ? `${permSuite.korkhausIdealLu} mm` : '—'}
                          </td>
                          <td className="py-2.5 px-3">
                            {permSuite.korkhausDiff === null ? (
                              <span className="text-navy-400">{tr(lang, 'أدخل القواطع الأربع وطول القوس الأمامي', 'Enter 4 incisors & Lu')}</span>
                            ) : (
                              <span className={Math.abs(permSuite.korkhausDiff) > 1.5 ? 'text-amber-700 font-medium' : 'text-emerald-700 font-medium'}>
                                {permSuite.korkhausDiff > 1.5
                                  ? `▲ ${tr(lang, 'بروز أمامي', 'Proclined')} (+${permSuite.korkhausDiff} mm)`
                                  : permSuite.korkhausDiff < -1.5
                                  ? `▼ ${tr(lang, 'تراجع أمامي', 'Retroclined')} (${permSuite.korkhausDiff} mm)`
                                  : `✓ ${tr(lang, 'طول أمامي متوازن', 'Balanced Lu')}`}
                              </span>
                            )}
                          </td>
                        </tr>

                        {/* 7. Ashley-Howe Basal Index (Inference I & II) */}
                        <tr>
                          <td className="py-2.5 px-3">
                            <span className="font-bold text-navy-900">07. Ashley-Howe (Inf. I &amp; II)</span>
                            <span className="block text-[10px] font-mono text-navy-400">PMBAW vs PMD · PMBAW/TTM×100</span>
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums font-bold text-navy-900">
                            {permSuite.ashleyHowePct ?? '—'}%
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums text-navy-500">&gt; 44.0%</td>
                          <td className="py-2.5 px-3 space-y-0.5">
                            <span className={`block text-[11px] font-medium ${permSuite.ashleyExpansionPossible ? 'text-emerald-700' : 'text-amber-700'}`}>
                              Inf I: {permSuite.ashleyInferenceI}
                            </span>
                            <span className={`block ${permSuite.ashleyHowePct !== null && permSuite.ashleyHowePct < 37 ? 'text-rose-700 font-medium' : permSuite.ashleyHowePct !== null && permSuite.ashleyHowePct <= 44 ? 'text-amber-700 font-medium' : 'text-emerald-700 font-medium'}`}>
                              Inf II: {permSuite.ashleyHoweCategory}
                            </span>
                          </td>
                        </tr>

                        {/* 8. Little's & Peck & Peck */}
                        <tr>
                          <td className="py-2.5 px-3">
                            <span className="font-bold text-navy-900">08. Little&apos;s &amp; Peck-Peck</span>
                            <span className="block text-[10px] font-mono text-navy-400">∑5 Contacts · MD/FL %</span>
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums font-bold text-navy-900">
                            {permSuite.littleSum} mm
                          </td>
                          <td className="py-2.5 px-3 text-end font-mono tabular-nums text-navy-500">0–3mm · C88–92/L90–95%</td>
                          <td className="py-2.5 px-3 space-y-0.5">
                            <span className="block text-navy-800 font-medium">{permSuite.littleSeverity}</span>
                            <span className="block text-[10px] font-mono text-navy-500">
                              MD/FL: #42 {permSuite.peck42 ?? '—'}% · #41 {permSuite.peck41 ?? '—'}% · #31 {permSuite.peck31 ?? '—'}% · #32 {permSuite.peck32 ?? '—'}%
                            </span>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ================================================================= */}
          {/* PROTOCOL 02: MIXED DENTITION SPLIT WORKSTATION (7 ANALYSES)       */}
          {/* ================================================================= */}
          {manualLabView === 'mixed' && (
            <div className="space-y-4">
              {mixedSuite.dentitionGuardWarningAr && (
                <div className="px-4 py-2.5 bg-amber-50 border border-amber-300 rounded-xl flex items-center gap-2 text-xs text-amber-950">
                  <AlertTriangle className="w-4 h-4 text-brand-orange shrink-0" />
                  <span>{lang === 'ar' ? mixedSuite.dentitionGuardWarningAr : mixedSuite.dentitionGuardWarningEn}</span>
                </div>
              )}
              {mixedSuite.incisorRangeWarningAr && (
                <div className="px-4 py-2 bg-navy-50 border border-navy-200 rounded-xl flex items-center gap-2 text-xs text-navy-800">
                  <AlertTriangle className="w-4 h-4 text-brand-blue shrink-0" />
                  <span>{lang === 'ar' ? mixedSuite.incisorRangeWarningAr : mixedSuite.incisorRangeWarningEn}</span>
                </div>
              )}
              {/* Protocol Action & Calibration Ribbon */}
              <div className="bg-white border border-navy-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-navy-600">{tr(lang, 'الجنس:', 'Sex:')}</span>
                    <div className="inline-flex border border-navy-200 rounded-md overflow-hidden">
                      {(['male', 'female'] as const).map((sx) => (
                        <button
                          key={sx}
                          type="button"
                          onClick={() => setMixedInput((p) => ({ ...p, sex: sx }))}
                          className={`px-2.5 py-1 text-xs font-semibold ${
                            mixedInput.sex === sx ? 'bg-navy-900 text-white' : 'bg-white text-navy-700 hover:bg-navy-50'
                          }`}
                        >
                          {sx === 'male' ? tr(lang, 'ذكر', 'M') : tr(lang, 'أنثى', 'F')}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-navy-600">{tr(lang, 'ثقة مويرز:', 'Moyers %:')}</span>
                    <div className="inline-flex border border-navy-200 rounded-md overflow-hidden">
                      {([50, 75, 85, 95] as const).map((conf) => (
                        <button
                          key={conf}
                          type="button"
                          onClick={() => setMixedInput((p) => ({ ...p, moyersConfidence: conf }))}
                          className={`px-2 py-1 text-xs font-mono font-bold ${
                            mixedInput.moyersConfidence === conf
                              ? 'bg-brand-orange text-navy-950'
                              : 'bg-white text-navy-700 hover:bg-navy-50'
                          }`}
                        >
                          {conf}%
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-navy-600">{tr(lang, 'مصدر الناب (3):', 'Canine (3):')}</span>
                    <div className="inline-flex border border-navy-200 rounded-md overflow-hidden">
                      <button
                        type="button"
                        onClick={() => setMixedInput((p) => ({ ...p, canineSource: 'radiographic' }))}
                        className={`px-2.5 py-1 text-xs font-semibold ${
                          mixedInput.canineSource === 'radiographic'
                            ? 'bg-navy-900 text-white'
                            : 'bg-white text-navy-700 hover:bg-navy-50'
                        }`}
                      >
                        {tr(lang, 'قياس الأشعة (هوكابا)', 'X-ray (Huckaba)')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setMixedInput((p) => ({ ...p, canineSource: 'predicted' }))}
                        className={`px-2.5 py-1 text-xs font-semibold ${
                          mixedInput.canineSource === 'predicted'
                            ? 'bg-navy-900 text-white'
                            : 'bg-white text-navy-700 hover:bg-navy-50'
                        }`}
                      >
                        {tr(lang, 'التنبؤ الحسابي', 'Predicted')}
                      </button>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={isExampleMode || !mixedSuite.dentitionGuardValid}
                  onClick={handleSaveMixedDentition}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-navy-900 hover:bg-navy-800 disabled:opacity-45 text-white text-xs font-semibold rounded-lg"
                >
                  <Save className="w-3.5 h-3.5 text-brand-orange" />
                  <span>{tr(lang, 'حفظ تحاليل الأسنان المختلطة (8 تحاليل)', 'Save Mixed Dentition Analyses (8)')}</span>
                </button>
              </div>

              {/* Asymmetric Split Console */}
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
                {/* LEFT/START COLUMN: Incisors + Space Available + Huckaba 4-Quadrant Matrix */}
                <div className="xl:col-span-6 bg-white border border-navy-200 rounded-xl divide-y divide-navy-200 overflow-hidden">
                  {/* Step 01: Permanent & Primary Incisors */}
                  <div className="p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="text-[11px] font-mono font-bold text-brand-blue">01 / INCISOR LIABILITY &amp; PREDICTORS</span>
                        <h4 className="text-xs font-bold text-navy-900 mt-0.5">
                          {tr(lang, 'عرض القواطع الدائمة واللبنية (مفتاح مويرز وتاناكا والتنبؤ بالناب)', 'Permanent & Primary Incisors (Moyers, Tanaka & Canine Key)')}
                        </h4>
                      </div>
                      <span className="text-[11px] font-mono tabular-nums text-navy-600">
                        {tr(lang, 'تنبؤ الناب:', 'Pred 3:')} U <strong>{fmtNum(mixedSuite.predictedCanineU)}</strong> / L <strong>{fmtNum(mixedSuite.predictedCanineL)}</strong> mm
                      </span>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="border border-navy-200 rounded-lg p-3 space-y-2.5 bg-navy-50/30">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-navy-900">{tr(lang, 'السفلية الدائمة (42–32)', 'Lower Perm (42–32)')}</span>
                          <span className="font-mono tabular-nums font-bold text-brand-orange">∑ = {fmtNum(mixedSuite.sumLowerIncisors)} mm</span>
                        </div>
                        <div className="grid grid-cols-4 gap-1.5" dir="ltr">
                          {(['w42', 'w41', 'w31', 'w32'] as const).map((k) => (
                            <label key={k} className="text-center">
                              <span className="block text-[10px] font-mono text-navy-500 mb-0.5">{k.slice(1)}</span>
                              <input
                                type="number"
                                step="0.1"
                                placeholder="—"
                                value={mixedInput[k] ?? ''}
                                onChange={(e) => setMixedInput((p) => ({ ...p, [k]: parsePositiveNum(e.target.value) }))}
                                className="w-full py-1 border border-navy-200 rounded text-xs text-center font-mono tabular-nums bg-white"
                              />
                            </label>
                          ))}
                        </div>
                        <label className="flex items-center justify-between text-[11px] text-navy-600 pt-1 border-t border-navy-200/70">
                          <span>{tr(lang, 'مجموع اللبنية (82–72):', 'Primary Sum (82–72):')}</span>
                          <span className="inline-flex items-center gap-1">
                            <input
                              type="number"
                              step="0.5"
                              placeholder="—"
                              value={mixedInput.primaryLowerIncisorsSum ?? ''}
                              onChange={(e) => setMixedInput((p) => ({ ...p, primaryLowerIncisorsSum: parsePositiveNum(e.target.value) }))}
                              className="w-16 px-1.5 py-0.5 border border-navy-300 rounded font-mono tabular-nums text-xs text-center bg-white"
                            />
                            <span className="font-mono text-navy-400">mm</span>
                          </span>
                        </label>
                      </div>

                      <div className="border border-navy-200 rounded-lg p-3 space-y-2.5 bg-navy-50/30">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-navy-900">{tr(lang, 'العلوية الدائمة (12–22)', 'Upper Perm (12–22)')}</span>
                          <span className="font-mono tabular-nums font-bold text-navy-900">∑ = {fmtNum(mixedSuite.sumUpperIncisors)} mm</span>
                        </div>
                        <div className="grid grid-cols-4 gap-1.5" dir="ltr">
                          {(['w12', 'w11', 'w21', 'w22'] as const).map((k) => (
                            <label key={k} className="text-center">
                              <span className="block text-[10px] font-mono text-navy-500 mb-0.5">{k.slice(1)}</span>
                              <input
                                type="number"
                                step="0.1"
                                placeholder="—"
                                value={mixedInput[k] ?? ''}
                                onChange={(e) => setMixedInput((p) => ({ ...p, [k]: parsePositiveNum(e.target.value) }))}
                                className="w-full py-1 border border-navy-200 rounded text-xs text-center font-mono tabular-nums bg-white"
                              />
                            </label>
                          ))}
                        </div>
                        <label className="flex items-center justify-between text-[11px] text-navy-600 pt-1 border-t border-navy-200/70">
                          <span>{tr(lang, 'مجموع اللبنية (52–62):', 'Primary Sum (52–62):')}</span>
                          <span className="inline-flex items-center gap-1">
                            <input
                              type="number"
                              step="0.5"
                              placeholder="—"
                              value={mixedInput.primaryUpperIncisorsSum ?? ''}
                              onChange={(e) => setMixedInput((p) => ({ ...p, primaryUpperIncisorsSum: parsePositiveNum(e.target.value) }))}
                              className="w-16 px-1.5 py-0.5 border border-navy-300 rounded font-mono tabular-nums text-xs text-center bg-white"
                            />
                            <span className="font-mono text-navy-400">mm</span>
                          </span>
                        </label>
                      </div>
                    </div>
                  </div>

                  {/* Step 02: Space Available Method (Quadrant Direct vs Brass-Wire Arch Perimeter) */}
                  <div className="p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="text-[11px] font-mono font-bold text-brand-blue">02 / SPACE AVAILABLE PROTOCOL</span>
                        <h4 className="text-xs font-bold text-navy-900 mt-0.5">
                          {tr(lang, 'قياس المساحة المتاحة (Space Available — وحشي 2 ← أنسي 6 أو محيط القوس 6–6)', 'Space Available Method (Quadrant Segment vs Full Arch Perimeter)')}
                        </h4>
                      </div>
                      <div className="inline-flex border border-navy-200 rounded-md overflow-hidden text-[11px]">
                        <button
                          type="button"
                          onClick={() => setMixedInput((p) => ({ ...p, spaceMode: 'quadrant' }))}
                          className={`px-2.5 py-1 font-semibold ${
                            mixedInput.spaceMode === 'quadrant' ? 'bg-navy-900 text-white' : 'bg-white text-navy-700 hover:bg-navy-50'
                          }`}
                        >
                          {tr(lang, 'مباشر للأرباع (UR/UL/LR/LL)', 'Direct Quadrants')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setMixedInput((p) => ({ ...p, spaceMode: 'arch_perimeter' }))}
                          className={`px-2.5 py-1 font-semibold ${
                            mixedInput.spaceMode === 'arch_perimeter' ? 'bg-navy-900 text-white' : 'bg-white text-navy-700 hover:bg-navy-50'
                          }`}
                        >
                          {tr(lang, 'محيط القوس بالسلك (6–6)', 'Arch Perimeter (6–6)')}
                        </button>
                      </div>
                    </div>

                    {mixedInput.spaceMode === 'arch_perimeter' ? (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-navy-50/50 border border-navy-200 rounded-lg p-3 text-xs">
                        <label className="space-y-1">
                          <span className="font-bold text-navy-900 block">
                            {tr(lang, 'محيط القوس العلوي الكلي (أنسي 16 ← 26):', 'Upper Arch Perimeter (16M–26M):')}
                          </span>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              step="0.5"
                              placeholder="—"
                              value={mixedInput.archPerimeterU ?? ''}
                              onChange={(e) => setMixedInput((p) => ({ ...p, archPerimeterU: parsePositiveNum(e.target.value) }))}
                              className="w-24 px-2 py-1 border border-navy-300 rounded font-mono tabular-nums text-xs bg-white font-semibold"
                            />
                            <span className="text-[11px] font-mono text-navy-500">
                              → {tr(lang, 'لكل ربع:', 'Quad:')} <strong>{fmtNum(mixedSuite.effectiveSpaceUR)}</strong> mm
                            </span>
                          </div>
                        </label>
                        <label className="space-y-1">
                          <span className="font-bold text-navy-900 block">
                            {tr(lang, 'محيط القوس السفلي الكلي (أنسي 46 ← 36):', 'Lower Arch Perimeter (46M–36M):')}
                          </span>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              step="0.5"
                              placeholder="—"
                              value={mixedInput.archPerimeterL ?? ''}
                              onChange={(e) => setMixedInput((p) => ({ ...p, archPerimeterL: parsePositiveNum(e.target.value) }))}
                              className="w-24 px-2 py-1 border border-navy-300 rounded font-mono tabular-nums text-xs bg-white font-semibold"
                            />
                            <span className="text-[11px] font-mono text-navy-500">
                              → {tr(lang, 'لكل ربع:', 'Quad:')} <strong>{fmtNum(mixedSuite.effectiveSpaceLR)}</strong> mm
                            </span>
                          </div>
                        </label>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-navy-50/50 border border-navy-200 rounded-lg text-[11px] font-mono tabular-nums text-navy-700">
                        <span>
                          {tr(lang, 'المساحة الخلفية المتاحة:', 'Post. Space Avail:')} U <strong>{fmtNum(mixedSuite.totalPostSpaceUpper)}</strong> · L <strong>{fmtNum(mixedSuite.totalPostSpaceLower)}</strong> mm
                        </span>
                        <span>
                          {tr(lang, 'محيط القوس الإجمالي:', 'Total Arch Space:')} U <strong>{fmtNum(mixedSuite.totalSpaceAvailUpper)}</strong> · L <strong>{fmtNum(mixedSuite.totalSpaceAvailLower)}</strong> mm
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Step 03: 4-Quadrant Measurements & Huckaba Matrix */}
                  <div className="p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="text-[11px] font-mono font-bold text-brand-blue">03 / HUCKABA &amp; QUADRANT RADIOLOGY MATRIX</span>
                        <h4 className="text-xs font-bold text-navy-900 mt-0.5">
                          {tr(
                            lang,
                            'المساحة المتاحة، اللبنية (c+d+e)، المرجع لهوكابا (d/e)، الناب (3) والضواحك (4+5) بالأشعة',
                            'Available Space, Primary c+d+e, Huckaba Ref Tooth (M_true / M_xray), Canine (3) & Premolars (4+5)',
                          )}
                        </h4>
                      </div>
                    </div>

                    <div className="overflow-x-auto border border-navy-200 rounded-lg">
                      <table className="w-full text-[11px]">
                        <thead className="bg-navy-50 text-navy-700 border-b border-navy-200">
                          <tr>
                            <th className="py-2 px-2 text-start">{tr(lang, 'الربع', 'Quad')}</th>
                            <th className="py-2 px-1.5 text-center">{tr(lang, 'المساحة المتاحة', 'Space Avail')}</th>
                            <th className="py-2 px-1.5 text-center">{tr(lang, 'لبنية c+d+e', 'c+d+e')}</th>
                            <th className="py-2 px-1.5 text-center">{tr(lang, 'مرجع القالب M', 'Cast M_true')}</th>
                            <th className="py-2 px-1.5 text-center">{tr(lang, 'مرجع الأشعة M′', 'X-ray M_xray')}</th>
                            <th className="py-2 px-1.5 text-center">{tr(lang, 'الناب 3 أشعة (حقيقي)', 'X-ray 3 (True)')}</th>
                            <th className="py-2 px-1.5 text-center">{tr(lang, 'الضواحك 4+5 (حقيقي)', 'X-ray 4+5 (True)')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-navy-100 font-mono tabular-nums">
                          {(
                            [
                              ['UR', 'spaceUR', 'primaryCdeUR', 'castRefToothUR', 'xrayRefToothUR', 'xrayCanineUR', 'xrayPmUR', mixedSuite.effectiveSpaceUR, mixedSuite.huckabaTrueCanineUR, mixedSuite.corrPmUR],
                              ['UL', 'spaceUL', 'primaryCdeUL', 'castRefToothUL', 'xrayRefToothUL', 'xrayCanineUL', 'xrayPmUL', mixedSuite.effectiveSpaceUL, mixedSuite.huckabaTrueCanineUL, mixedSuite.corrPmUL],
                              ['LR', 'spaceLR', 'primaryCdeLR', 'castRefToothLR', 'xrayRefToothLR', 'xrayCanineLR', 'xrayPmLR', mixedSuite.effectiveSpaceLR, mixedSuite.huckabaTrueCanineLR, mixedSuite.corrPmLR],
                              ['LL', 'spaceLL', 'primaryCdeLL', 'castRefToothLL', 'xrayRefToothLL', 'xrayCanineLL', 'xrayPmLL', mixedSuite.effectiveSpaceLL, mixedSuite.huckabaTrueCanineLL, mixedSuite.corrPmLL],
                            ] as const
                          ).map(([q, spK, cdeK, mTrueK, mXrayK, canK, pmK, effSp, true3, true45]) => (
                            <tr key={q}>
                              <td className="py-2 px-2 font-bold text-navy-900">{q}</td>
                              <td className="py-2 px-1 text-center">
                                {mixedInput.spaceMode === 'arch_perimeter' ? (
                                  <span className="inline-block w-14 py-1 bg-navy-50 border border-navy-200 rounded text-navy-900 font-bold">
                                    {fmtNum(effSp)}
                                  </span>
                                ) : (
                                  <input
                                    type="number"
                                    step="0.5"
                                    placeholder="—"
                                    value={mixedInput[spK] ?? ''}
                                    onChange={(e) => setMixedInput((p) => ({ ...p, [spK]: parsePositiveNum(e.target.value) }))}
                                    className="w-14 px-1 py-1 border border-navy-200 rounded text-center bg-white"
                                  />
                                )}
                              </td>
                              <td className="py-2 px-1 text-center">
                                <input
                                  type="number"
                                  step="0.5"
                                  placeholder="—"
                                  value={mixedInput[cdeK] ?? ''}
                                  onChange={(e) => setMixedInput((p) => ({ ...p, [cdeK]: parsePositiveNum(e.target.value) }))}
                                  className="w-14 px-1 py-1 border border-navy-200 rounded text-center bg-white"
                                />
                              </td>
                              <td className="py-2 px-1 text-center">
                                <input
                                  type="number"
                                  step="0.1"
                                  placeholder="—"
                                  value={mixedInput[mTrueK] ?? ''}
                                  onChange={(e) => setMixedInput((p) => ({ ...p, [mTrueK]: parsePositiveNum(e.target.value) }))}
                                  className="w-13 px-1 py-1 border border-navy-200 rounded text-center bg-white"
                                />
                              </td>
                              <td className="py-2 px-1 text-center">
                                <input
                                  type="number"
                                  step="0.1"
                                  placeholder="—"
                                  value={mixedInput[mXrayK] ?? ''}
                                  onChange={(e) => setMixedInput((p) => ({ ...p, [mXrayK]: parsePositiveNum(e.target.value) }))}
                                  className="w-13 px-1 py-1 border border-navy-200 rounded text-center bg-white"
                                />
                              </td>
                              <td className="py-2 px-1 text-center">
                                <div className="inline-flex flex-col items-center">
                                  <input
                                    type="number"
                                    step="0.1"
                                    placeholder="—"
                                    value={mixedInput[canK] ?? ''}
                                    onChange={(e) => setMixedInput((p) => ({ ...p, [canK]: parsePositiveNum(e.target.value) }))}
                                    className="w-13 px-1 py-1 border border-navy-200 rounded text-center bg-white"
                                  />
                                  <span className="text-[9px] text-brand-blue mt-0.5">{fmtNum(true3)} mm</span>
                                </div>
                              </td>
                              <td className="py-2 px-1 text-center">
                                <div className="inline-flex flex-col items-center">
                                  <input
                                    type="number"
                                    step="0.1"
                                    placeholder="—"
                                    value={mixedInput[pmK] ?? ''}
                                    onChange={(e) => setMixedInput((p) => ({ ...p, [pmK]: parsePositiveNum(e.target.value) }))}
                                    className="w-14 px-1 py-1 border border-navy-200 rounded text-center bg-white"
                                  />
                                  <span className="text-[9px] text-navy-500 mt-0.5">{fmtNum(true45)} mm</span>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <p className="text-[11px] text-navy-500">
                      {tr(
                        lang,
                        'معادلة هوكابا (Huckaba 1964): العرض الحقيقي = (عرض السن اللبني المرجعي على القالب M_true × عرض السن بالأشعة) ÷ عرض المرجع بالأشعة M_xray (لا يُفترض 1.0x بدون معايرة).',
                        'Huckaba Formula (1964): True Width = (Cast Primary Ref M_true × X-ray Tooth) / X-ray Primary Ref M_xray (never defaults to 1.0x uncalibrated).',
                      )}
                    </p>
                  </div>

                  {/* Step 04: Arch Widths & Occlusal */}
                  <div className="p-4 space-y-2.5">
                    <span className="text-[11px] font-mono font-bold text-brand-blue">04 / ARCH WIDTHS &amp; OCCLUSION</span>
                    <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 text-xs">
                      {(
                        [
                          ['intercanineU', '3-3 U', true],
                          ['intercanineL', '3-3 L', true],
                          ['intermolarU', '6-6 U', true],
                          ['intermolarL', '6-6 L', true],
                          ['overjet', 'Overjet', false],
                          ['overbite', 'Overbite', false],
                        ] as const
                      ).map(([k, lbl, positiveOnly]) => (
                        <label key={k} className="block">
                          <span className="block text-[10px] font-mono text-navy-500 mb-1">{lbl}</span>
                          <input
                            type="number"
                            step="0.5"
                            placeholder="—"
                            value={mixedInput[k] ?? ''}
                            onChange={(e) => {
                              const raw = e.target.value;
                              const nextVal = positiveOnly
                                ? parsePositiveNum(raw)
                                : raw.trim() === '' || Number.isNaN(Number(raw))
                                ? null
                                : Number(raw);
                              setMixedInput((p) => ({ ...p, [k]: nextVal }));
                            }}
                            className="w-full px-1.5 py-1 border border-navy-200 rounded text-center font-mono tabular-nums bg-white"
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                </div>

                {/* RIGHT/END COLUMN: Live Empirical Mixed Dentition Matrix */}
                <div className="xl:col-span-6 bg-white border border-navy-200 rounded-xl overflow-hidden">
                  <div className="px-4 py-3 bg-navy-50 border-b border-navy-200 flex items-center justify-between">
                    <div>
                      <span className="text-[11px] font-mono font-bold text-navy-500">MIXED DENTITION DIAGNOSTICS</span>
                      <h4 className="text-xs font-bold text-navy-900">
                        {tr(lang, 'نتائج التنبؤ بالمساحة عبر الأرباع الأربعة (8 تحاليل تشمل هوكابا ونانس والناب)', 'Cross-Method Quadrant Discrepancy Matrix (8 Analyses incl. Huckaba, Nance & Canine)')}
                      </h4>
                    </div>
                    <span className="text-[11px] font-mono text-navy-500">n = 8</span>
                  </div>

                  {/* Top 4 Telemetry Cells */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 divide-x divide-y sm:divide-y-0 divide-navy-200 border-b border-navy-200">
                    <div className="p-3">
                      <span className="block text-[10px] font-mono text-navy-500">SPACE AVAIL (POST)</span>
                      <div className="mt-1 font-mono tabular-nums text-sm font-bold text-navy-900">
                        U: {fmtNum(mixedSuite.totalPostSpaceUpper)} mm
                      </div>
                      <div className="font-mono tabular-nums text-sm font-bold text-navy-700">
                        L: {fmtNum(mixedSuite.totalPostSpaceLower)} mm
                      </div>
                    </div>

                    <div className="p-3">
                      <span className="block text-[10px] font-mono text-navy-500">HUCKABA (1964)</span>
                      <div className="mt-1 font-mono tabular-nums text-sm font-bold text-navy-900">
                        U: {fmtSigned(mixedSuite.huckabaTotalUpperDisc)}
                      </div>
                      <div className={`font-mono tabular-nums text-sm font-bold ${discTone(mixedSuite.huckabaTotalLowerDisc, 0, -2)}`}>
                        L: {fmtSigned(mixedSuite.huckabaTotalLowerDisc)} mm
                      </div>
                    </div>

                    <div className="p-3">
                      <span className="block text-[10px] font-mono text-navy-500">MOYERS ({mixedInput.moyersConfidence}%)</span>
                      <div className="mt-1 font-mono tabular-nums text-sm font-bold text-navy-900">
                        U: {fmtSigned(mixedSuite.moyersTotalUpperDisc)}
                      </div>
                      <div className={`font-mono tabular-nums text-sm font-bold ${discTone(mixedSuite.moyersTotalLowerDisc, 0, -2)}`}>
                        L: {fmtSigned(mixedSuite.moyersTotalLowerDisc)} mm
                      </div>
                    </div>

                    <div className="p-3">
                      <span className="block text-[10px] font-mono text-navy-500">NANCE LEEWAY</span>
                      <div className="mt-1 flex items-baseline gap-1">
                        <span className="text-lg font-bold font-mono tabular-nums text-brand-blue">
                          {fmtNum(mixedSuite.totalLowerLeeway)}
                        </span>
                        <span className="text-[11px] font-mono text-navy-400">mm (L)</span>
                      </div>
                      <span className="text-[11px] font-mono text-navy-500 block">U: {fmtNum(mixedSuite.totalUpperLeeway)} mm</span>
                    </div>
                  </div>

                  {/* Quadrant Results Comparison Table */}
                  <div className="overflow-x-auto border-b border-navy-200">
                    <table className="w-full text-xs">
                      <thead className="bg-navy-900 text-white">
                        <tr>
                          <th className="py-2 px-3 text-start">{tr(lang, 'طريقة التنبؤ', 'Method & Predicted 3+4+5')}</th>
                          <th className="py-2 px-2 text-center">UR</th>
                          <th className="py-2 px-2 text-center">UL</th>
                          <th className="py-2 px-2 text-center">LR</th>
                          <th className="py-2 px-2 text-center">LL</th>
                          <th className="py-2 px-3 text-end">{tr(lang, 'الإجمالي U / L', 'Total U / L')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-navy-100 font-mono tabular-nums">
                        <tr>
                          <td className="py-2.5 px-3 font-sans">
                            <span className="font-bold text-navy-900 block">
                              01. Moyers ({mixedInput.moyersConfidence}% · {mixedInput.sex === 'male' ? tr(lang, 'ذكر', 'M') : tr(lang, 'أنثى', 'F')})
                            </span>
                            <span className="text-[10px] font-mono text-navy-500">
                              Pred 3+4+5: U {fmtNum(mixedSuite.moyersUpperQuad)} / L {fmtNum(mixedSuite.moyersLowerQuad)} mm
                            </span>
                          </td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.moyersDiscUR, 0, -1.5)}`}>{fmtSigned(mixedSuite.moyersDiscUR)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.moyersDiscUL, 0, -1.5)}`}>{fmtSigned(mixedSuite.moyersDiscUL)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.moyersDiscLR, 0, -1.5)}`}>{fmtSigned(mixedSuite.moyersDiscLR)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.moyersDiscLL, 0, -1.5)}`}>{fmtSigned(mixedSuite.moyersDiscLL)}</td>
                          <td className="py-2 px-3 text-end font-bold text-navy-900">
                            {fmtSigned(mixedSuite.moyersTotalUpperDisc)} / {fmtSigned(mixedSuite.moyersTotalLowerDisc)}
                          </td>
                        </tr>

                        <tr>
                          <td className="py-2.5 px-3 font-sans">
                            <span className="font-bold text-navy-900 block">02. Tanaka &amp; Johnston</span>
                            <span className="text-[10px] font-mono text-navy-500">
                              Pred 3+4+5: U {fmtNum(mixedSuite.tjUpperQuad)} / L {fmtNum(mixedSuite.tjLowerQuad)} mm
                            </span>
                          </td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.tjDiscUR, 0, -1.5)}`}>{fmtSigned(mixedSuite.tjDiscUR)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.tjDiscUL, 0, -1.5)}`}>{fmtSigned(mixedSuite.tjDiscUL)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.tjDiscLR, 0, -1.5)}`}>{fmtSigned(mixedSuite.tjDiscLR)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.tjDiscLL, 0, -1.5)}`}>{fmtSigned(mixedSuite.tjDiscLL)}</td>
                          <td className="py-2 px-3 text-end font-bold text-navy-900">
                            {fmtSigned(mixedSuite.tjTotalUpperDisc)} / {fmtSigned(mixedSuite.tjTotalLowerDisc)}
                          </td>
                        </tr>

                        <tr>
                          <td className="py-2.5 px-3 font-sans">
                            <span className="font-bold text-navy-900 block">03. Nance Radiographic (1947)</span>
                            <span className="text-[10px] font-mono text-navy-500">
                              Raw X-ray 3+4+5: {fmtNum(mixedSuite.nanceRadPredUR)}/{fmtNum(mixedSuite.nanceRadPredUL)} · {fmtNum(mixedSuite.nanceRadPredLR)}/{fmtNum(mixedSuite.nanceRadPredLL)}
                            </span>
                          </td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.nanceRadDiscUR, 0, -1.5)}`}>{fmtSigned(mixedSuite.nanceRadDiscUR)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.nanceRadDiscUL, 0, -1.5)}`}>{fmtSigned(mixedSuite.nanceRadDiscUL)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.nanceRadDiscLR, 0, -1.5)}`}>{fmtSigned(mixedSuite.nanceRadDiscLR)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.nanceRadDiscLL, 0, -1.5)}`}>{fmtSigned(mixedSuite.nanceRadDiscLL)}</td>
                          <td className="py-2 px-3 text-end font-bold text-navy-900">
                            {fmtSigned(mixedSuite.nanceRadTotalUpperDisc)} / {fmtSigned(mixedSuite.nanceRadTotalLowerDisc)}
                          </td>
                        </tr>

                        <tr className="bg-amber-50/40">
                          <td className="py-2.5 px-3 font-sans">
                            <span className="font-bold text-navy-900 block">
                              04. Huckaba (1964) — {mixedInput.canineSource === 'predicted' ? tr(lang, 'ناب متنبأ', 'Pred 3') : tr(lang, 'ناب أشعة', 'X-ray 3')}
                            </span>
                            <span className="text-[10px] font-mono text-navy-500">
                              True 3+4+5: {fmtNum(mixedSuite.huckabaPredUR)}/{fmtNum(mixedSuite.huckabaPredUL)} · {fmtNum(mixedSuite.huckabaPredLR)}/{fmtNum(mixedSuite.huckabaPredLL)}
                            </span>
                          </td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.huckabaDiscUR, 0, -1.5)}`}>{fmtSigned(mixedSuite.huckabaDiscUR)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.huckabaDiscUL, 0, -1.5)}`}>{fmtSigned(mixedSuite.huckabaDiscUL)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.huckabaDiscLR, 0, -1.5)}`}>{fmtSigned(mixedSuite.huckabaDiscLR)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.huckabaDiscLL, 0, -1.5)}`}>{fmtSigned(mixedSuite.huckabaDiscLL)}</td>
                          <td className="py-2 px-3 text-end font-bold text-navy-900">
                            {fmtSigned(mixedSuite.huckabaTotalUpperDisc)} / {fmtSigned(mixedSuite.huckabaTotalLowerDisc)}
                          </td>
                        </tr>

                        <tr>
                          <td className="py-2.5 px-3 font-sans">
                            <span className="font-bold text-navy-900 block">05. Hixon &amp; Oldfather (X-Ray)</span>
                            <span className="text-[10px] font-mono text-navy-500">
                              Chart (1958): L {fmtNum(mixedSuite.hixonPredLR)} / {fmtNum(mixedSuite.hixonPredLL)} mm
                            </span>
                          </td>
                          <td className="py-2 px-2 text-center text-navy-300">—</td>
                          <td className="py-2 px-2 text-center text-navy-300">—</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.hixonDiscLR, 0, -1.5)}`}>{fmtSigned(mixedSuite.hixonDiscLR)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.hixonDiscLL, 0, -1.5)}`}>{fmtSigned(mixedSuite.hixonDiscLL)}</td>
                          <td className="py-2 px-3 text-end font-bold text-navy-900">
                            L:{' '}
                            {mixedSuite.hixonDiscLR !== null && mixedSuite.hixonDiscLL !== null
                              ? fmtSigned(Number((mixedSuite.hixonDiscLR + mixedSuite.hixonDiscLL).toFixed(1)))
                              : '—'}
                          </td>
                        </tr>

                        <tr>
                          <td className="py-2.5 px-3 font-sans">
                            <span className="font-bold text-navy-900 block">06. Staley &amp; Kerber (X-Ray)</span>
                            <span className="text-[10px] font-mono text-navy-500">
                              Eq (1980): L {fmtNum(mixedSuite.staleyPredLR)} / {fmtNum(mixedSuite.staleyPredLL)} mm
                            </span>
                          </td>
                          <td className="py-2 px-2 text-center text-navy-300">—</td>
                          <td className="py-2 px-2 text-center text-navy-300">—</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.staleyDiscLR, 0, -1.5)}`}>{fmtSigned(mixedSuite.staleyDiscLR)}</td>
                          <td className={`py-2 px-2 text-center font-bold ${discTone(mixedSuite.staleyDiscLL, 0, -1.5)}`}>{fmtSigned(mixedSuite.staleyDiscLL)}</td>
                          <td className="py-2 px-3 text-end font-bold text-navy-900">
                            L:{' '}
                            {mixedSuite.staleyDiscLR !== null && mixedSuite.staleyDiscLL !== null
                              ? fmtSigned(Number((mixedSuite.staleyDiscLR + mixedSuite.staleyDiscLL).toFixed(1)))
                              : '—'}
                          </td>
                        </tr>

                        <tr className="bg-navy-50/60">
                          <td className="py-2.5 px-3 font-sans">
                            <span className="font-bold text-navy-900 block">07. Nance Leeway Space</span>
                            <span className="text-[10px] font-mono text-navy-500">Primary(c+d+e) − True(3+4+5)</span>
                          </td>
                          <td className="py-2 px-2 text-center font-bold text-brand-blue">{fmtSigned(mixedSuite.leewayUR)}</td>
                          <td className="py-2 px-2 text-center font-bold text-brand-blue">{fmtSigned(mixedSuite.leewayUL)}</td>
                          <td className="py-2 px-2 text-center font-bold text-brand-blue">{fmtSigned(mixedSuite.leewayLR)}</td>
                          <td className="py-2 px-2 text-center font-bold text-brand-blue">{fmtSigned(mixedSuite.leewayLL)}</td>
                          <td className="py-2 px-3 text-end font-bold text-navy-900">
                            {fmtSigned(mixedSuite.totalUpperLeeway)} / {fmtSigned(mixedSuite.totalLowerLeeway)}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>

                  {/* 07. Unerupted Canine (3) Comparison & Incisor Liability */}
                  <div className="p-4 space-y-3 bg-navy-50/40 text-xs">
                    <div className="border border-navy-200 rounded-lg p-3 bg-white">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-navy-900">
                          {tr(lang, 'تقييم الناب غير البازغ (3) — الأشعة مقابل التنبؤ الحسابي', 'Unerupted Canine (3) — Radiographic Huckaba vs Predicted')}
                        </span>
                        <span className="text-[11px] font-mono text-navy-500">
                          Mag (M/M′):{' '}
                          {fmtNum(mixedSuite.huckabaMagUR, tr(lang, 'غير معاير', 'Uncal'))} ·{' '}
                          {fmtNum(mixedSuite.huckabaMagUL, tr(lang, 'غير معاير', 'Uncal'))} ·{' '}
                          {fmtNum(mixedSuite.huckabaMagLR, tr(lang, 'غير معاير', 'Uncal'))} ·{' '}
                          {fmtNum(mixedSuite.huckabaMagLL, tr(lang, 'غير معاير', 'Uncal'))}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-2 font-mono tabular-nums text-[11px]">
                        <div className="p-2 bg-navy-50 rounded border border-navy-100">
                          <span className="text-navy-500 block">UR #13</span>
                          <strong className="text-navy-900">{fmtNum(mixedSuite.huckabaTrueCanineUR)} mm</strong>
                          <span className="block text-[10px] text-navy-400">Pred: {fmtNum(mixedSuite.predictedCanineU)}</span>
                        </div>
                        <div className="p-2 bg-navy-50 rounded border border-navy-100">
                          <span className="text-navy-500 block">UL #23</span>
                          <strong className="text-navy-900">{fmtNum(mixedSuite.huckabaTrueCanineUL)} mm</strong>
                          <span className="block text-[10px] text-navy-400">Pred: {fmtNum(mixedSuite.predictedCanineU)}</span>
                        </div>
                        <div className="p-2 bg-navy-50 rounded border border-navy-100">
                          <span className="text-navy-500 block">LR #43</span>
                          <strong className="text-navy-900">{fmtNum(mixedSuite.huckabaTrueCanineLR)} mm</strong>
                          <span className="block text-[10px] text-navy-400">Pred: {fmtNum(mixedSuite.predictedCanineL)}</span>
                        </div>
                        <div className="p-2 bg-navy-50 rounded border border-navy-100">
                          <span className="text-navy-500 block">LL #33</span>
                          <strong className="text-navy-900">{fmtNum(mixedSuite.huckabaTrueCanineLL)} mm</strong>
                          <span className="block text-[10px] text-navy-400">Pred: {fmtNum(mixedSuite.predictedCanineL)}</span>
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="border border-navy-200 rounded-lg p-3 bg-white">
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-navy-900">08. {tr(lang, 'عجز القواطع العلوي', 'Upper Incisor Liability')}</span>
                          <span className="font-mono font-bold text-navy-900">{fmtSigned(mixedSuite.upperIncisorLiability)} mm</span>
                        </div>
                        <p className="text-[11px] text-navy-500 mt-1">
                          {tr(lang, 'المتوسط القياسي ~ 7.6 مم (يعوّض بنمو بين الأنياب وبروز القواطع العلوية)', 'Textbook norm ~7.6 mm (compensated by intercanine growth & labial inclination)')}
                        </p>
                      </div>
                      <div className="border border-navy-200 rounded-lg p-3 bg-white">
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-navy-900">08. {tr(lang, 'عجز القواطع السفلي', 'Lower Incisor Liability')}</span>
                          <span className="font-mono font-bold text-navy-900">{fmtSigned(mixedSuite.lowerIncisorLiability)} mm</span>
                        </div>
                        <p className="text-[11px] text-navy-500 mt-1">
                          {tr(lang, 'المتوسط القياسي ~ 6.0 مم (يُستفاد من فضاء نانس الفائض السفلي للحفاظ على المسافة)', 'Textbook norm ~6.0 mm (preserved via lower E-space / lingual arch)')}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ================================================================= */}
          {/* PROTOCOL 03: MANUAL CEPHALOMETRIC WORKSHEET (16 METRICS / 5 DOMAINS)*/}
          {/* ================================================================= */}
          {manualLabView === 'ceph' && (() => {
            const filledCount = MANUAL_CEPH_FIELDS.filter((f) => {
              const v = manualCephValues[f.key];
              return v !== undefined && v.trim() !== '' && !Number.isNaN(Number(v));
            }).length;

            const anbVal = manualCephValues.ANB?.trim() ? Number(manualCephValues.ANB) : null;
            const fmaVal = manualCephValues.FMA?.trim() ? Number(manualCephValues.FMA) : null;
            const impaVal = manualCephValues.IMPA?.trim() ? Number(manualCephValues.IMPA) : null;

            return (
              <div className="space-y-4">
                {/* Protocol Action & Live Ceph Synthesis Header */}
                <div className="bg-white border border-navy-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-4">
                  <div className="flex flex-wrap items-center gap-6 text-xs">
                    <div>
                      <span className="block text-[10px] font-mono text-navy-400">ENTERED METRICS</span>
                      <span className="font-mono font-bold text-sm text-navy-900 tabular-nums">{filledCount} / {MANUAL_CEPH_FIELDS.length}</span>
                    </div>
                    <div className="h-7 w-px bg-navy-200 hidden sm:block" />
                    <div>
                      <span className="block text-[10px] font-mono text-navy-400">SAGITTAL CLASS (ANB)</span>
                      <span className="font-bold text-navy-900">
                        {anbVal === null || Number.isNaN(anbVal)
                          ? '—'
                          : anbVal > 4
                          ? `Class II (${anbVal}°)`
                          : anbVal < 0
                          ? `Class III (${anbVal}°)`
                          : `Class I (${anbVal}°)`}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10px] font-mono text-navy-400">VERTICAL (FMA)</span>
                      <span className="font-bold text-navy-900">
                        {fmaVal === null || Number.isNaN(fmaVal)
                          ? '—'
                          : fmaVal > 28
                          ? tr(lang, `عمودي (${fmaVal}°)`, `High Angle (${fmaVal}°)`)
                          : fmaVal < 22
                          ? tr(lang, `أفقي (${fmaVal}°)`, `Low Angle (${fmaVal}°)`)
                          : tr(lang, `متوازن (${fmaVal}°)`, `Normo (${fmaVal}°)`)}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10px] font-mono text-navy-400">LOWER INCISOR (IMPA)</span>
                      <span className="font-bold text-navy-900">
                        {impaVal === null || Number.isNaN(impaVal)
                          ? '—'
                          : impaVal > 95
                          ? tr(lang, `متقدم (${impaVal}°)`, `Proclined (${impaVal}°)`)
                          : impaVal < 85
                          ? tr(lang, `منكفئ (${impaVal}°)`, `Retroclined (${impaVal}°)`)
                          : tr(lang, `طبيعي (${impaVal}°)`, `Normal (${impaVal}°)`)}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setManualCephValues({})}
                      className="px-3 py-2 border border-navy-200 text-navy-700 hover:bg-navy-50 text-xs font-semibold rounded-lg"
                    >
                      {tr(lang, 'تفريغ الحقول', 'Clear')}
                    </button>
                    <button
                      type="button"
                      disabled={isExampleMode}
                      onClick={handleSaveManualCeph}
                      className="inline-flex items-center gap-1.5 px-4 py-2 bg-navy-900 hover:bg-navy-800 disabled:opacity-45 text-white text-xs font-semibold rounded-lg"
                    >
                      <Save className="w-3.5 h-3.5 text-brand-orange" />
                      <span>{tr(lang, 'حفظ قياسات السيفالومتري اليدوية (مسودة)', 'Save Manual Ceph (Draft)')}</span>
                    </button>
                  </div>
                </div>

                {/* Categorized 5-Domain Cephalometric Tables */}
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
                  {MANUAL_CEPH_DOMAIN_GROUPS.map((group) => {
                    const fields = MANUAL_CEPH_FIELDS.filter((f) => f.domain === group.id);
                    return (
                      <div
                        key={group.id}
                        className={`bg-white border border-navy-200 rounded-xl overflow-hidden ${
                          group.id === 'soft' ? 'lg:col-span-2' : ''
                        }`}
                      >
                        <div className="px-4 py-2.5 bg-navy-50 border-b border-navy-200 flex items-center justify-between">
                          <h4 className="text-xs font-bold text-navy-900">
                            {lang === 'ar' ? `${group.code}. ${group.ar}` : group.en}
                          </h4>
                          <span className="text-[10px] font-mono text-navy-400">{fields.length} metrics</span>
                        </div>
                        <table className="w-full text-xs">
                          <thead className="border-b border-navy-100 text-navy-500 text-[11px]">
                            <tr>
                              <th className="py-2 px-3 text-start font-medium">{tr(lang, 'القياس', 'Parameter')}</th>
                              <th className="py-2 px-2 text-center font-medium">{tr(lang, 'الطبيعي', 'Norm')}</th>
                              <th className="py-2 px-2 text-center font-medium">{tr(lang, 'القيمة', 'Value')}</th>
                              <th className="py-2 px-3 text-start font-medium hidden sm:table-cell">{tr(lang, 'الانحراف والتشخيص', 'Deviation & Interpretation')}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-navy-100">
                            {fields.map((f) => {
                              const raw = manualCephValues[f.key] ?? '';
                              const num = raw.trim() !== '' && !Number.isNaN(Number(raw)) ? Number(raw) : null;
                              const isOut = num !== null && (num > f.maxNorm || num < f.minNorm);
                              const statusText =
                                num === null
                                  ? tr(lang, 'غير مدخل', 'Not entered')
                                  : num > f.maxNorm
                                  ? `▲ ${f.highInterp}`
                                  : num < f.minNorm
                                  ? `▼ ${f.lowInterp}`
                                  : `✓ ${tr(lang, 'ضمن الطبيعي', 'Normal')}`;

                              const span = Math.max(1, f.scaleMax - f.scaleMin);
                              const normLeftPct = Math.max(0, Math.min(100, ((f.minNorm - f.scaleMin) / span) * 100));
                              const normWidthPct = Math.max(4, Math.min(100 - normLeftPct, ((f.maxNorm - f.minNorm) / span) * 100));
                              const valPct = num !== null ? Math.max(2, Math.min(98, ((num - f.scaleMin) / span) * 100)) : null;

                              return (
                                <tr key={f.key} className="hover:bg-navy-50/40">
                                  <td className="py-2 px-3 font-medium text-navy-900">
                                    {lang === 'ar' ? f.labelAr : f.labelEn}
                                  </td>
                                  <td className="py-2 px-2 text-center font-mono tabular-nums text-[11px] text-navy-500 whitespace-nowrap">
                                    {f.normRange}
                                  </td>
                                  <td className="py-2 px-2 text-center">
                                    <div className="inline-flex items-center gap-1">
                                      <input
                                        type="number"
                                        step="0.5"
                                        value={raw}
                                        placeholder="—"
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setManualCephValues((prev) => {
                                            const next = { ...prev, [f.key]: val };
                                            if ((f.key === 'SNA' || f.key === 'SNB') && next.SNA && next.SNB) {
                                              const snaN = Number(next.SNA);
                                              const snbN = Number(next.SNB);
                                              if (!Number.isNaN(snaN) && !Number.isNaN(snbN)) {
                                                next.ANB = String(Number((snaN - snbN).toFixed(1)));
                                              }
                                            }
                                            return next;
                                          });
                                        }}
                                        className="w-16 px-1.5 py-1 border border-navy-300 rounded bg-white font-mono tabular-nums text-xs text-center font-semibold text-navy-900 focus:border-brand-blue focus:outline-none"
                                      />
                                      <span className="text-[10px] font-mono text-navy-400">
                                        {f.unit === 'deg' ? '°' : 'mm'}
                                      </span>
                                    </div>
                                  </td>
                                  <td className="py-2 px-3 hidden sm:table-cell">
                                    <div className="space-y-1">
                                      <div className="relative h-1.5 bg-navy-100 rounded-full overflow-hidden" dir="ltr">
                                        <div
                                          className="absolute top-0 bottom-0 bg-emerald-200"
                                          style={{ left: `${normLeftPct}%`, width: `${normWidthPct}%` }}
                                        />
                                        {valPct !== null && (
                                          <div
                                            className={`absolute top-0 bottom-0 w-1.5 rounded-full -translate-x-1/2 ${
                                              isOut ? 'bg-brand-orange' : 'bg-emerald-700'
                                            }`}
                                            style={{ left: `${valPct}%` }}
                                          />
                                        )}
                                      </div>
                                      <span
                                        className={`block text-[11px] font-medium ${
                                          num === null ? 'text-navy-400' : isOut ? 'text-amber-700' : 'text-emerald-700'
                                        }`}
                                      >
                                        {statusText}
                                      </span>
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {/* 1. Cephalometric Tracing Studio */}
      {subMode === 'ceph' && (
        <CephTracingStudio
          patient={patient}
          stage={stage}
          lang={lang}
          role={role}
          actorName={actorName}
          actorUserId={actorUserId}
          orthoPerms={orthoPerms}
          onChange={onChange}
        />
      )}

      {/* 2. Clinical Photo Analysis Studio */}
      {subMode === 'photo' && (
        <PhotoAnalysisStudio
          patient={patient}
          stage={stage}
          lang={lang}
          role={role}
          actorName={actorName}
          orthoPerms={orthoPerms}
          onChange={onChange}
        />
      )}

      {/* 3. 3D Intraoral Scanner + Synced Bolton & Space Discrepancy */}
      {subMode === 'scanner' && (
        <div className="space-y-5">
          <Model3DViewer
            open={true}
            embedded={true}
            lang={lang}
            initialUrl={default3dMedia?.originalUrl}
            title={
              default3dMedia
                ? `${default3dMedia.title} — ${tr(lang, 'وحدة قياس الماسح الضوئي', '3D Scanner Measurement Studio')}`
                : undefined
            }
            onToothWidthMeasured={(fdi, widthMm) => {
              setToothWidths((prev) => ({ ...prev, [fdi]: widthMm }));
              setLastSyncedTooth({ fdi, mm: widthMm });
            }}
            onSaveSuite={handleSaveScannerSuite}
          />

          {/* Integrated Bolton & Space Discrepancy Workbench */}
          <div className="bg-white border border-navy-200 rounded-xl p-5 space-y-5">
            {boltonStats.dentitionGuardWarningAr && (
              <div className="px-4 py-2.5 bg-amber-50 border border-amber-300 rounded-xl flex items-center gap-2 text-xs text-amber-950">
                <AlertTriangle className="w-4 h-4 text-brand-orange shrink-0" />
                <span>{lang === 'ar' ? boltonStats.dentitionGuardWarningAr : boltonStats.dentitionGuardWarningEn}</span>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-navy-900">
                  {tr(lang, 'تحليل بولتون والمسافة المرتبط بالماسح الضوئي (mm)', 'Scanner-Linked Bolton Ratio & Arch Space Discrepancy')}
                </h3>
                <p className="text-xs text-navy-500 mt-0.5">
                  {lastSyncedTooth
                    ? tr(
                        lang,
                        `تم ترحيل قياس السن #${lastSyncedTooth.fdi} من الماسح الضوئي تلقائياً (${lastSyncedTooth.mm} مم)`,
                        `Synced Tooth #${lastSyncedTooth.fdi} from 3D scanner (${lastSyncedTooth.mm} mm)`,
                      )
                    : tr(
                        lang,
                        'المرجع: Bolton (1958) للإطباق الدائم فقط — استخدم أداة "عرض سن لبولتون" في الماسح أعلاه أو أدخل القيم بالمليمتر',
                        'Bolton (1958) for permanent dentition only — measure directly on the 3D scanner above or edit values manually',
                      )}
                </p>
              </div>
              <button
                type="button"
                disabled={isExampleMode || !boltonStats.dentitionGuardValid}
                onClick={() => handleSaveBolton(false)}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-navy-900 hover:bg-navy-800 disabled:opacity-45 text-white text-xs font-semibold rounded-lg"
              >
                <Save className="w-4 h-4 text-brand-orange" />
                <span>{tr(lang, 'حفظ تحليل بولتون والمسافة', 'Save Bolton Analysis')}</span>
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="p-4 border border-navy-200 rounded-lg space-y-3 bg-navy-50/40">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-navy-900">
                    {tr(lang, 'الفك العلوي (16–26) بالملم', 'Upper Arch Widths (mm)')}
                  </span>
                  <label className="text-xs text-navy-600 flex items-center gap-1.5">
                    <span>{tr(lang, 'المساحة المتاحة (6M–6M):', 'Space Available (6M–6M):')}</span>
                    <input
                      type="number"
                      step="0.5"
                      value={spaceUStr}
                      placeholder="—"
                      onChange={(e) => setSpaceUStr(e.target.value)}
                      className="w-20 px-2 py-1 border border-navy-300 rounded font-mono tabular-nums text-xs bg-white"
                    />
                  </label>
                </div>
                <div className="grid grid-cols-6 gap-2" dir="ltr">
                  {upperTeeth.map((fdi) => (
                    <div key={fdi} className="text-center">
                      <span className="block text-[11px] font-mono text-navy-500 mb-0.5">{fdi}</span>
                      <input
                        type="number"
                        step="0.1"
                        placeholder="—"
                        value={toothWidths[fdi] ?? ''}
                        onChange={(e) => setToothWidthFromInput(fdi, e.target.value)}
                        className={`w-full px-1.5 py-1 text-xs text-center font-mono tabular-nums border rounded bg-white ${
                          lastSyncedTooth?.fdi === fdi ? 'border-brand-orange ring-1 ring-brand-orange' : 'border-navy-200'
                        }`}
                      />
                    </div>
                  ))}
                </div>
              </div>

              <div className="p-4 border border-navy-200 rounded-lg space-y-3 bg-navy-50/40">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-navy-900">
                    {tr(lang, 'الفك السفلي (46–36) بالملم', 'Lower Arch Widths (mm)')}
                  </span>
                  <label className="text-xs text-navy-600 flex items-center gap-1.5">
                    <span>{tr(lang, 'المساحة المتاحة (6M–6M):', 'Space Available (6M–6M):')}</span>
                    <input
                      type="number"
                      step="0.5"
                      value={spaceLStr}
                      placeholder="—"
                      onChange={(e) => setSpaceLStr(e.target.value)}
                      className="w-20 px-2 py-1 border border-navy-300 rounded font-mono tabular-nums text-xs bg-white"
                    />
                  </label>
                </div>
                <div className="grid grid-cols-6 gap-2" dir="ltr">
                  {lowerTeeth.map((fdi) => (
                    <div key={fdi} className="text-center">
                      <span className="block text-[11px] font-mono text-navy-500 mb-0.5">{fdi}</span>
                      <input
                        type="number"
                        step="0.1"
                        placeholder="—"
                        value={toothWidths[fdi] ?? ''}
                        onChange={(e) => setToothWidthFromInput(fdi, e.target.value)}
                        className={`w-full px-1.5 py-1 text-xs text-center font-mono tabular-nums border rounded bg-white ${
                          lastSyncedTooth?.fdi === fdi ? 'border-brand-orange ring-1 ring-brand-orange' : 'border-navy-200'
                        }`}
                      />
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 pt-1">
              <div className="p-3.5 bg-navy-50 border border-navy-200 rounded-lg">
                <p className="text-xs text-navy-500">{tr(lang, 'نسبة بولتون الأمامية', 'Bolton Anterior')}</p>
                <p className="text-xl font-bold font-mono tabular-nums text-navy-900 mt-1">
                  {fmtNum(boltonStats.anteriorRatio, '%')}
                </p>
                <p className="text-[11px] text-navy-500 mt-0.5">
                  {boltonStats.anteriorExcess === null || !boltonStats.anteriorExcessArch
                    ? tr(lang, 'أدخل الأسنان الأمامية الـ12', 'Enter all 12 anterior teeth')
                    : boltonStats.anteriorExcessArch === 'lower'
                    ? tr(lang, `زيادة سفلية ${boltonStats.anteriorExcess} مم`, `Mand +${boltonStats.anteriorExcess}mm`)
                    : tr(lang, `زيادة علوية ${boltonStats.anteriorExcess} مم`, `Max +${boltonStats.anteriorExcess}mm`)}
                </p>
              </div>
              <div className="p-3.5 bg-navy-50 border border-navy-200 rounded-lg">
                <p className="text-xs text-navy-500">{tr(lang, 'نسبة بولتون الكلية', 'Bolton Overall')}</p>
                <p className="text-xl font-bold font-mono tabular-nums text-navy-900 mt-1">
                  {fmtNum(boltonStats.overallRatio, '%')}
                </p>
                <p className="text-[11px] text-navy-500 mt-0.5">
                  {boltonStats.overallExcess === null || !boltonStats.overallExcessArch
                    ? tr(lang, 'أدخل الـ24 سناً الدائمة', 'Enter all 24 permanent teeth')
                    : boltonStats.overallExcessArch === 'lower'
                    ? tr(lang, `زيادة سفلية ${boltonStats.overallExcess} مم`, `Mand +${boltonStats.overallExcess}mm`)
                    : tr(lang, `زيادة علوية ${boltonStats.overallExcess} مم`, `Max +${boltonStats.overallExcess}mm`)}
                </p>
              </div>
              <div className="p-3.5 bg-navy-50 border border-navy-200 rounded-lg">
                <p className="text-xs text-navy-500">{tr(lang, 'فرق المسافة العلوي (5–5)', 'Upper Discrepancy (5–5)')}</p>
                <p className={`text-xl font-bold font-mono tabular-nums mt-1 ${discTone(boltonStats.upperDiscrepancy)}`}>
                  {fmtSigned(boltonStats.upperDiscrepancy, ' mm')}
                </p>
                <p className="text-[11px] text-navy-500 mt-0.5 font-mono tabular-nums">
                  Req (5–5): {fmtNum(boltonStats.u10, ' mm')}
                </p>
              </div>
              <div className="p-3.5 bg-navy-50 border border-navy-200 rounded-lg">
                <p className="text-xs text-navy-500">{tr(lang, 'فرق المسافة السفلي (5–5)', 'Lower Discrepancy (5–5)')}</p>
                <p className={`text-xl font-bold font-mono tabular-nums mt-1 ${discTone(boltonStats.lowerDiscrepancy)}`}>
                  {fmtSigned(boltonStats.lowerDiscrepancy, ' mm')}
                </p>
                <p className="text-[11px] text-navy-500 mt-0.5 font-mono tabular-nums">
                  Req (5–5): {fmtNum(boltonStats.l10, ' mm')}
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 4. CBCT 3D Multi-Planar DICOM Suite */}
      {subMode === 'cbct' && (
        <CbctStudio
          patient={patient}
          stage={stage}
          lang={lang}
          role={role}
          actorName={actorName}
          initialUrl={defaultDicomMedia?.originalUrl}
          onChange={onChange}
        />
      )}

      {/* 5. Longitudinal Comparison & Saved History */}
      {subMode === 'compare' && (
        <div className="space-y-6">
          <div className="bg-white border border-navy-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center gap-2 text-sm font-bold text-navy-900">
              <Table className="w-4 h-4 text-brand-orange" />
              <span>{tr(lang, 'مقارنة التحليلات المحفوظة عبر مراحل العلاج', 'Longitudinal Analyses Comparison & Versions')}</span>
            </div>

            {patient.analyses.length === 0 ? (
              <p className="text-xs text-navy-500">{tr(lang, 'لا توجد تحليلات محفوظة بعد.', 'No saved analyses yet.')}</p>
            ) : (
              <div className="space-y-5">
                {cephHistory.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="border-b border-navy-200 text-navy-500">
                          <th className="py-2 text-start">{tr(lang, 'القياس السيفالومتري', 'Ceph Metric')}</th>
                          {cephHistory.map((a) => (
                            <th key={a.id} className="py-2 text-end font-mono tabular-nums">
                              {a.stage} (v{a.version})
                            </th>
                          ))}
                          <th className="py-2 text-end">{tr(lang, 'المرجع', 'Norm')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-navy-100">
                        {reportableCephMetrics(cephHistory[0].metrics).map((m) => (
                          <tr key={m.key}>
                            <td className="py-2 font-medium text-navy-900">{lang === 'ar' ? m.labelAr : m.labelEn}</td>
                            {cephHistory.map((a) => {
                              const match = a.metrics.find((x) => x.key === m.key);
                              return (
                                <td key={a.id} className="py-2 text-end font-mono tabular-nums text-navy-900">
                                  {match?.value !== null && match?.value !== undefined ? `${match.value} ${m.unit}` : '—'}
                                </td>
                              );
                            })}
                            <td className="py-2 text-end font-mono tabular-nums text-navy-500">{m.normRange}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <div className="pt-4 border-t border-navy-100 space-y-2.5">
                  <h4 className="text-xs font-bold text-navy-800">
                    {tr(lang, 'سجل جميع الدراسات والتحليلات المحفوظة (سيفالومتري / صور / 3D / CBCT)', 'All Saved Diagnostic Analyses')}
                  </h4>
                  {patient.analyses.map((a) => {
                    const approvalStatus = getAnalysisApprovalStatus(a);
                    const approvalBadge = getAnalysisApprovalBadgeLabel(a, lang);
                    const isDistinctDoctor =
                      (!a.approvedByUserId || !actorUserId || a.approvedByUserId !== actorUserId) &&
                      a.approvedBy?.trim().toLowerCase() !== actorName.trim().toLowerCase();
                    const canSecondSignCeph =
                      canApproveMeasurements &&
                      a.analysisType === 'cephalometric' &&
                      !a.isManualEntry &&
                      a.analysisSystem !== 'manual' &&
                      approvalStatus === 'pending_second_approval' &&
                      isDistinctDoctor;

                    return (
                    <div
                      key={a.id}
                      className="p-3.5 bg-navy-50/60 border border-navy-200 rounded-xl space-y-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="font-bold text-navy-900">{a.templateName}</span>
                          <span className="mx-2 text-navy-300">·</span>
                          <span className="font-mono tabular-nums text-navy-600">{a.stage} · v{a.version}</span>
                          <p className="text-[11px] text-navy-500 mt-0.5">
                            {a.examiner} · {a.createdAt.slice(0, 10)} · {a.calibrationSource}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <span
                            className={`font-mono text-[11px] font-semibold px-2 py-0.5 rounded border ${
                              approvalStatus === 'approved'
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                : approvalStatus === 'pending_second_approval'
                                ? 'bg-amber-50 border-amber-300 text-amber-900'
                                : 'bg-white border-navy-200 text-navy-700'
                            }`}
                          >
                            {approvalBadge}
                          </span>
                          {canSecondSignCeph && (
                              <button
                                type="button"
                                onClick={() => {
                                  const nowIso = new Date().toISOString();
                                  onChange(
                                    {
                                      ...patient,
                                      analyses: patient.analyses.map((item) =>
                                        item.id === a.id
                                          ? {
                                              ...item,
                                              approvalStatus: 'approved',
                                              approvedVersion: item.approvedVersion ?? item.version,
                                              secondaryApprovedBy: actorName,
                                              secondaryApprovedByUserId: actorUserId,
                                              secondaryApprovedAt: nowIso,
                                            }
                                          : item,
                                      ),
                                    },
                                    {
                                      ar: `توقيع الاعتماد المزدوج المستقل على التحليل ${a.templateName} (الإصدار v${a.version})`,
                                      en: `Dual independent clinician approval on ${a.templateName} (v${a.version})`,
                                    },
                                  );
                                }}
                                className="px-2 py-0.5 bg-teal-700 hover:bg-teal-800 text-white rounded text-[10px] font-semibold"
                              >
                                {tr(lang, 'اعتماد طبيب (2)', '2nd Doctor Sign-Off')}
                              </button>
                            )}
                        </div>
                      </div>

                      {a.metrics.length > 0 && (
                        <div className="flex flex-wrap gap-3 pt-1.5 border-t border-navy-100 text-[11px]">
                          {a.metrics
                            .filter((m) => m.value !== null)
                            .slice(0, 6)
                            .map((m) => (
                              <span key={m.key} className="text-navy-700 font-mono tabular-nums">
                                <span className="font-sans text-navy-500">{lang === 'ar' ? m.labelAr : m.labelEn}:</span>{' '}
                                <strong className="text-navy-900">
                                  {m.value} {m.unit}
                                </strong>
                              </span>
                            ))}
                        </div>
                      )}
                      {a.cbctFindings?.notes && (
                        <p className="text-[11px] text-navy-600">{a.cbctFindings.notes}</p>
                      )}
                    </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

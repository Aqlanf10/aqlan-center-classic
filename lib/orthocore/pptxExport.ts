import PptxGenJS from 'pptxgenjs';
import { clinicTodayYmd } from "../clinicZone";
import {
  ClinicSettings,
  ExamField,
  Language,
  MeasurementAnalysis,
  MechanotherapySpec,
  MediaRecord,
  PatientCase,
  ProblemCategory,
  ProblemItem,
  ToothStatus,
  TreatmentGoal,
  TreatmentSession,
  TriStateField,
} from "./types";
import { STAGE_LABELS, VIEW_TYPE_LABELS } from "./translations";
import { PhotoModeId, computeBoltonAndSpace, reportableCephMetrics } from "./orthoMath";
import { syncAutoProblems } from "./problemExtractor";
import { scrubCaseForAnonymizedExport } from "./aqlanAiEngine";
import {
  DocumentFinalitySummary,
  evaluateDocumentFinality,
  filterCaseToOfficiallyApprovedOnly,
} from "./approvalGovernance";
import {
  FrontalOverlayVariant,
  renderCephalometricTracingImage,
  renderMediaForSlide,
  renderPhotoAnalysisImage,
} from './canvasTracingRenderer';

export interface PresentationSlideConfig {
  id: string;
  labelAr: string;
  labelEn: string;
  enabled: boolean;
}

export const DEFAULT_SLIDES: PresentationSlideConfig[] = [
  { id: 'cover', labelAr: '1. الغلاف وبيانات الحالة والطبيب', labelEn: '1. Title & Conference Cover Slide', enabled: true },
  { id: 'interview', labelAr: '2. المقابلة السريرية والاستبيان (Interview)', labelEn: '2. I. Interview & Patient Questionnaire', enabled: true },
  { id: 'montage', labelAr: '3. مجمع الصور التشخيصية الأولية (T0 Montage)', labelEn: '3. Initial Diagnostic Records Montage (T0)', enabled: true },
  {
    id: 'extraoral_profile_smile',
    labelAr: '4. خارج الفم: النظرة العامة + تحليل البروفايل والابتسامة بالرسم',
    labelEn: '4. II. Extraoral: Overview, Traced Profile & Smile Analysis',
    enabled: true,
  },
  {
    id: 'extraoral_proportions',
    labelAr: '5. خارج الفم: الأخماس العرضية والأثلاث العمودية بالرسم',
    labelEn: '5. II. Extraoral: Traced Rule of Fifths & Facial Thirds',
    enabled: true,
  },
  {
    id: 'intraoral_exam',
    labelAr: '6. داخل الفم: الصور المرسومة وتحليل الأقواس والإطباق',
    labelEn: '6. II. Intraoral: Traced Occlusal & Buccal Photo Analyses',
    enabled: true,
  },
  {
    id: 'opg',
    labelAr: '7. أشعة البانوراما (OPG) ومخطط بالمر / FDI السني',
    labelEn: '7. Panoramic X-Ray (OPG) & Palmer / FDI Dental Chart',
    enabled: true,
  },
  {
    id: 'ceph_xray',
    labelAr: '8. أشعة السيفالومتري + السيفالو المرسومة (Traced Ceph)',
    labelEn: '8. Lateral Cephalogram & Traced Cephalometric Overlay',
    enabled: true,
  },
  {
    id: 'ceph_analysis',
    labelAr: '9. جدول تحاليل السيفالومتري الشامل (مصنّف علمياً)',
    labelEn: '9. Cephalometric Analysis Table (Grouped by Area of Study)',
    enabled: true,
  },
  {
    id: 'cast_bolton',
    labelAr: '10. قياسات الأسنان والنماذج (بولتون + الدائمة + المختلطة + 3D)',
    labelEn: '10. Dental & Cast Analyses (Bolton, Permanent, Mixed & 3D)',
    enabled: true,
  },
  {
    id: 'diagnosis',
    labelAr: '11. التشخيص السريري وقائمة المشكلات الكاملة',
    labelEn: '11. Formal Diagnosis & Complete Problem List',
    enabled: true,
  },
  {
    id: 'objectives',
    labelAr: '12. الأهداف العلاجية المرقّمة (Treatment Objectives)',
    labelEn: '12. Numbered Treatment Objectives',
    enabled: true,
  },
  {
    id: 'plan_matrix',
    labelAr: '13. الخطة العلاجية والاستراتيجيات لكل مشكلة موجودة',
    labelEn: '13. Complete Treatment Plan Matrix (Every Problem Mapped)',
    enabled: true,
  },
  {
    id: 'mechanotherapy',
    labelAr: '14. البيوميكانيك وبروتوكول العلاج التفصيلي (3 مراحل)',
    labelEn: '14. Detailed Biomechanics & Mechanotherapy (3 Stages)',
    enabled: true,
  },
  {
    id: 'adjustments',
    labelAr: '15. صور الجلسات المتسلسلة والإجراءات والإنهاء (Debonding)',
    labelEn: '15. Sequential Session Photos, Procedures & Debonding',
    enabled: true,
  },
  {
    id: 'retention_closing',
    labelAr: '16. بروتوكول التثبيت والمتابعة وشريحة الختام',
    labelEn: '16. Retention Protocol, Follow-Up & Closing Slide',
    enabled: true,
  },
];

// Theme Palette (Academic Orthodontic Conference Identity)
const C = {
  navy: '0B1F3A',
  navyDark: '071529',
  slate900: '0F172A',
  slate800: '1E293B',
  slate600: '475569',
  slate400: '94A3B8',
  slate200: 'E2E8F0',
  slate100: 'F1F5F9',
  bgLight: 'F8FAFC',
  white: 'FFFFFF',
  teal: '0F766E',
  tealLight: 'CCFBF1',
  tealBg: 'F0FDFA',
  orange: 'F5922E',
  orangeBg: 'FFF7ED',
  rose: 'BE123C',
  roseBg: 'FFF1F2',
  amber: 'B45309',
  amberBg: 'FFFBEB',
  emerald: '047857',
  emeraldBg: 'ECFDF5',
};

const FONT = 'Arial';

function calcAgeText(dob: string, isAr: boolean): string {
  if (!dob) return '—';
  const birth = new Date(dob);
  if (Number.isNaN(birth.getTime())) return '—';
  const now = new Date();
  let age = now.getFullYear() - birth.getFullYear();
  const m = now.getMonth() - birth.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < birth.getDate())) age--;
  return isAr ? `${age} سنة` : `${age} yrs`;
}

function formatTriState(f: TriStateField | undefined, isAr: boolean): string {
  if (!f) return '—';
  if (f.value?.trim()) return f.value.trim();
  if (f.status === 'none') return isAr ? 'لا يوجد / سليم' : 'None / Negative';
  if (f.status === 'unknown') return isAr ? 'غير معروف' : 'Unknown';
  return isAr ? 'غير مسجل' : 'Not recorded';
}

function formatExamField(f: ExamField | undefined, isAr: boolean): string {
  if (!f) return '—';
  if (f.value?.trim()) return f.value.trim();
  if (f.status === 'normal') return isAr ? 'طبيعي' : 'Normal / Within normal limits';
  if (f.status === 'not_applicable') return isAr ? 'لا ينطبق' : 'N/A';
  return isAr ? 'غير مفحوص' : 'Not examined';
}

function parseNormRange(normStr: string): { min: number; max: number } | null {
  if (!normStr) return null;
  const pmMatch = normStr.match(/(-?\d+(?:\.\d+)?)\s*(?:°|deg|mm|%)?\s*±\s*(\d+(?:\.\d+)?)/i);
  if (pmMatch) {
    const mid = parseFloat(pmMatch[1]);
    const tol = parseFloat(pmMatch[2]);
    return { min: mid - tol, max: mid + tol };
  }
  const rangeMatch = normStr.match(/(-?\d+(?:\.\d+)?)\s*(?:°|deg|mm|%)?\s*[–\-~]\s*(-?\d+(?:\.\d+)?)/i);
  if (rangeMatch) {
    const a = parseFloat(rangeMatch[1]);
    const b = parseFloat(rangeMatch[2]);
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  return null;
}

function isMetricOutOfNorm(val: number | null, normStr: string): 'high' | 'low' | 'normal' | 'unknown' {
  if (val === null || Number.isNaN(val)) return 'unknown';
  const r = parseNormRange(normStr);
  if (!r) return 'unknown';
  if (val > r.max) return 'high';
  if (val < r.min) return 'low';
  return 'normal';
}

function ordinalEn(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}

const CEPH_DOMAIN_GROUPS: Array<{
  id: string;
  labelAr: string;
  labelEn: string;
  keys: string[];
}> = [
  { id: 'cranial', labelAr: 'قاعدة الجمجمة', labelEn: 'Cranial Base', keys: ['SADDLE_ANGLE'] },
  { id: 'maxilla', labelAr: 'الفك العلوي لقاعدة الجمجمة', labelEn: 'Maxillary to Cranial Base', keys: ['SNA', 'CO_A'] },
  {
    id: 'mandible',
    labelAr: 'الفك السفلي لقاعدة الجمجمة',
    labelEn: 'Mandible to Cranial Base',
    keys: ['SNB', 'CO_GN', 'ARTICULAR_ANGLE', 'GONIAL_ANGLE'],
  },
  { id: 'max_mand', labelAr: 'العلاقة بين الفكين', labelEn: 'Maxillo-Mandibular Rel.', keys: ['ANB', 'WITS_MM'] },
  {
    id: 'vertical',
    labelAr: 'الارتفاع العمودي ونمط النمو',
    labelEn: 'Vertical Height & Growth',
    keys: ['FMA', 'SN_GOGN', 'LAFH', 'JARABAK_SUM', 'FACIAL_AXIS'],
  },
  {
    id: 'dental',
    labelAr: 'موضع القواطع العلوية والسفلية',
    labelEn: 'Max. & Mand. Incisors',
    keys: ['U1_SN', 'U1_NA_DEG', 'U1_NA_MM', 'IMPA', 'FMIA', 'L1_NB_DEG', 'L1_NB_MM', 'INTERINCISAL'],
  },
  { id: 'soft', labelAr: 'الأنسجة الرخوة والبروفايل', labelEn: 'Soft Tissue Profile', keys: ['NASOLABIAL', 'LS_ELINE', 'LI_ELINE'] },
];

const CATEGORY_LABELS: Record<ProblemCategory, { ar: string; en: string; color: string; bg: string }> = {
  skeletal: { ar: 'هيكلي', en: 'Skeletal', color: C.rose, bg: C.roseBg },
  dental: { ar: 'سني', en: 'Dental', color: C.teal, bg: C.tealBg },
  soft_tissue: { ar: 'أنسجة رخوة', en: 'Soft Tissue', color: C.amber, bg: C.amberBg },
  functional: { ar: 'وظيفي / TMJ', en: 'Functional', color: '4338CA', bg: 'EEF2FF' },
  other: { ar: 'أخرى', en: 'Other', color: C.slate600, bg: C.slate100 },
};

const TOOTH_STATUS_STYLE: Record<ToothStatus, { labelAr: string; labelEn: string; fill: string; text: string }> = {
  present: { labelAr: 'سليم / موجود', labelEn: 'Present', fill: C.white, text: C.slate900 },
  missing: { labelAr: 'مفقود / مخلوع', labelEn: 'Missing / Extracted', fill: 'FECDD3', text: '9F1239' },
  unerupted: { labelAr: 'غير بازغ', labelEn: 'Unerupted', fill: C.slate100, text: C.slate600 },
  impacted: { labelAr: 'منطمر', labelEn: 'Impacted', fill: 'FDE68A', text: '92400E' },
  restored: { labelAr: 'مرمم', labelEn: 'Restored', fill: 'E0F2FE', text: '0369A1' },
  caries: { labelAr: 'نخر / تسوس', labelEn: 'Caries', fill: 'FFE4E6', text: C.rose },
  extract_planned: { labelAr: 'مخطط للخلع', labelEn: 'Planned Ext.', fill: 'FED7AA', text: '9A3412' },
  bracketed: { labelAr: 'مثبت حاصرة', labelEn: 'Bracketed', fill: C.tealBg, text: C.teal },
};

/**
 * Generates an accurate clinical orthodontic Treatment Goal + Biomechanical Strategy
 * for any ProblemItem that doesn't yet have a manually linked TreatmentGoal row,
 * ensuring 100% of problems in the Problem List appear in the Treatment Plan Matrix!
 */
function synthesizePlanForProblem(
  prob: ProblemItem,
  mech: MechanotherapySpec,
  isAr: boolean,
): { planText: string; strategyText: string } {
  const hay = `${prob.id} ${prob.title} ${prob.description}`.toLowerCase();
  const bracketInfo = mech.bracketSlot || mech.bracketPrescription || (isAr ? 'جهاز تقويم ثابت' : 'Fixed orthodontic appliance');
  const elasticsInfo = mech.elasticsProtocol || (isAr ? 'مطاط بين فكي موجه' : 'Intermaxillary elastics');
  const anchorInfo = mech.anchoragePlan || (isAr ? 'تحكم بالارتكاز الخلفي' : 'Posterior anchorage control');

  // 1. Skeletal Class II / III / Vertical / Asymmetry
  if (prob.category === 'skeletal') {
    if (/iii|ثالث|مقعر|concave/.test(hay)) {
      return {
        planText: isAr
          ? 'تمويه تقويمي/تعديل نمو لعلاقة الصنف الثالث وتحسين التوازن السهمي'
          : 'Orthodontic camouflage / orthopedic modification of Class III sagittal discrepancy',
        strategyText: isAr
          ? `ضبط محاور القواطع، مطاط Class III (${elasticsInfo})، مع تعزيز الارتكاز (${anchorInfo})`
          : `Incisor torque control, Class III elastics (${elasticsInfo}), and anchorage control (${anchorInfo})`,
      };
    }
    if (/ii|ثان|تراجع|convex|محدب/.test(hay)) {
      return {
        planText: isAr
          ? 'تحسين العلاقة السهمية بين الفكين وتقليل التفاوت الهيكلي للصنف الثاني'
          : 'Correct sagittal maxillo-mandibular discrepancy & harmonize Class II profile',
        strategyText: isAr
          ? `إرجاع موجه للقوس العلوي مع ارتكاز (${anchorInfo}) ومطاط Class II (${elasticsInfo})`
          : `Controlled maxillary retraction with ${anchorInfo} & Class II mechanics (${elasticsInfo})`,
      };
    }
    if (/عمودي|vertical|high angle|عالي|ثلث|lower/.test(hay)) {
      return {
        planText: isAr
          ? 'التحكم بالبعد العمودي ومنع الدوران الخلفي للفك السفلي أثناء الرصف'
          : 'Control vertical dimension & prevent clockwise mandibular rotation',
        strategyText: isAr
          ? 'تجنب البزوغ الخلفي للأرحاء، استخدام TPA / زرعات TAD عند الحاجة، وميكانيكا غرز موجهة'
          : 'Prevent molar extrusion, utilize vertical anchorage (TPA / TADs as needed), and controlled intrusion mechanics',
      };
    }
    return {
      planText: isAr ? 'تحسين التناظر والتناسب الهيكلي الوجهي المتاح' : 'Optimize facial skeletal symmetry & proportions',
      strategyText: isAr ? `تنسيق الأقواس السنية وضبط مستوى الإطباق عبر (${bracketInfo})` : `Coordinate dental arches & occlusal plane via ${bracketInfo}`,
    };
  }

  // 2. Dental Specific Findings
  if (/molar|أرحاء/.test(hay)) {
    return {
      planText: isAr
        ? 'تحقيق علاقة أرحاء صنف أول (Class I Molar) مستقرة ثنائية الجانب'
        : 'Achieve stable bilateral Class I first molar relationship',
      strategyText: isAr
        ? `ميكانيكا انزلاقية على أسلاك مستطيلة SS، مطاط بين فكي (${elasticsInfo})، وضبط الارتكاز (${anchorInfo})`
        : `Sliding mechanics on rectangular SS wires, ${elasticsInfo}, and ${anchorInfo}`,
    };
  }
  if (/canine|أنياب/.test(hay)) {
    return {
      planText: isAr
        ? 'تحقيق علاقة أنياب صنف أول (Class I Canine) وإرشاد نابي وظيفي'
        : 'Achieve bilateral Class I canine relationship & canine guidance',
      strategyText: isAr
        ? `إرجاع/تعديل موضع الأنياب بسلسلة مرنة/نوابض NiTi على أسلاك SS مع (${elasticsInfo})`
        : `Canine retraction/positioning via power chain / NiTi coil springs on SS archwires & ${elasticsInfo}`,
    };
  }
  if (/deep bite|overbite|عميقة|قوس سبي|spee/.test(hay)) {
    return {
      planText: isAr
        ? 'فتح العضة العميقة وتسطيح قوس سبي لتحقيق تغطية عمودية مثالية (2–3 مم)'
        : 'Correct deep overbite & level Curve of Spee to ideal 2–3 mm (20–30%) overlap',
      strategyText: isAr
        ? 'تسوية تدريجية بأسلاك NiTi ثم أسلاك SS ذات قوس سبي معكوس (Reverse Curve of Spee) وغرز أمامي نسبي'
        : 'Sequential NiTi leveling followed by Reverse Curve of Spee SS archwires, bite turbos & relative incisor intrusion',
    };
  }
  if (/open bite|مفتوحة/.test(hay)) {
    return {
      planText: isAr
        ? 'إغلاق العضة المفتوحة وتحقيق تغطية أمامية وظيفية موجبة'
        : 'Close anterior/posterior open bite & establish positive incisor overlap',
      strategyText: isAr
        ? 'إيقاف العادات اللسانية، التحكم العمودي الخلفي، ومطاطات عمودية أمامية (Box / Vertical Elastics) بمرحلة الإنهاء'
        : 'Eliminate tongue habit, posterior vertical control, and anterior box/vertical settling elastics',
    };
  }
  if (/overjet|بروز أفقي|proclin|ميلان أمامي/.test(hay)) {
    return {
      planText: isAr
        ? 'إنقاص البروز الأفقي (Overjet) وتصحيح ميلان القواطع إلى 2–3 مم'
        : 'Reduce excessive overjet & normalize incisor inclination to 2–3 mm',
      strategyText: isAr
        ? `إرجاع كتلي أمامي (En-masse / Two-step retraction) على سلك 0.019×0.025 SS مع خطاطيف وضبط عزم الجذور (Torque)`
        : `Controlled anterior retraction on 0.019×0.025 SS wire with crimpable hooks, power chains/coils & lingual root torque`,
    };
  }
  if (/crossbite|معكوس/.test(hay)) {
    return {
      planText: isAr
        ? 'تصحيح العضة المعكوسة وتحقيق تراكب عرضي/أمامي سليم'
        : 'Correct anterior/posterior crossbite & establish normal transverse/labial overlap',
      strategyText: isAr
        ? 'رفع العضة مؤقتاً (Bite Turbos)، توسيع متناسق للقوس العلوي، ومطاط متصالب (Cross Elastics) عند اللزوم'
        : 'Temporary occlusal disclusion (bite turbos), coordinated maxillary arch expansion & cross-elastics as needed',
    };
  }
  if (/midline|خط متوسط|الخط المتوسط/.test(hay)) {
    return {
      planText: isAr
        ? 'مطابقة الخط المتوسط السني العلوي والسفلي مع الخط الناصف الوجهي'
        : 'Coincide maxillary and mandibular dental midlines with facial midline',
      strategyText: isAr
        ? 'إغلاق مسافات تفاضلي غير متناظر مع مطاطات خط متوسط مائلة (Asymmetric / Midline Elastics)'
        : 'Differential asymmetric space mechanics & diagonal midline intermaxillary elastics',
    };
  }
  if (/spacing|diastema|فراغ|فلجة/.test(hay)) {
    return {
      planText: isAr
        ? 'إغلاق الفراغات السنية وتوحيد نقاط التماس الداني مع تثبيت دائم'
        : 'Consolidate arch spaces, establish tight proximal contacts & prevent relapse',
      strategyText: isAr
        ? 'رصف الأسنان ثم شد متسلسل بسلسلة مطاطية مستمرة (Continuous Power Chain) على سلك SS مستطيل + مثبت ثابت'
        : 'Leveling followed by elastomeric chain space consolidation on rectangular SS wire + bonded lingual retainer',
    };
  }
  if (/crowd|ازدحام|تراكب|عجز مسافة|discrepancy|little/.test(hay)) {
    return {
      planText: isAr
        ? 'حل الازدحام السني ورصف الأسنان ضمن القاعدة العظمية السنخية'
        : 'Resolve dental crowding & align teeth stably within basal alveolar bone',
      strategyText: isAr
        ? `تسلسل أسلاك NiTi الحرارية (0.014 → 0.016 → 0.018 → مستطيل) مع توفير المسافة المقررة بالخطة (توسيع لطيف / IPR / خلع عند الاستطباب)`
        : `Sequential thermal NiTi archwires (0.014 → 0.016 → 0.018 → rectangular) with planned space creation (arch development / IPR / extraction if indicated)`,
    };
  }
  if (/bolton|بولتون|peg|رباعية ضيقة/.test(hay)) {
    return {
      planText: isAr
        ? 'معادلة تفاوت أحجام الأسنان (Bolton) لتحقيق إطباق أمامي وتواشج مثالي'
        : 'Compensate Bolton tooth-size discrepancy for ideal interdigitation & overjet/overbite',
      strategyText: isAr
        ? 'برد المينا المبرمج المحسوب بالمليمتر (IPR / Stripping) في القوس ذي الزيادة أو بناء تجميلي للأسنان الضيقة'
        : 'Calibrated interproximal enamel reduction (IPR) in the arch with tooth-mass excess or restorative buildup of narrow incisors',
    };
  }
  if (/constrict|tapered|ضيق|مستدق|corridor|ممر شدقي/.test(hay)) {
    return {
      planText: isAr
        ? 'تطوير وتوسيع شكل القوس السني وتحسين امتلاء الابتسامة العرضي'
        : 'Develop ovoid arch form, relieve transverse constriction & improve buccal smile fullness',
      strategyText: isAr
        ? 'تنسيق شكل الأقواس بأسلاك NiTi/SS عريضة متناظرة (أو موسع حنكي عند الاستطباب)'
        : 'Coordinated broad ovoid NiTi/SS archwires (or maxillary expander when indicated)',
    };
  }
  if (/impacted|منطمر/.test(hay)) {
    return {
      planText: isAr
        ? 'تأمين مسار بزوغ وجر تقويمي آمن للأسنان المنطمرة إلى القوس'
        : 'Create arch space & guide surgical-orthodontic traction of impacted tooth into alignment',
      strategyText: isAr
        ? 'فتح المسافة بنابض مفتوح (NiTi Open Coil Spring) على سلك صلب، ثم كشف جراحي وجر خفيف موجه'
        : 'Space creation via NiTi open-coil spring on rigid basewire, surgical exposure & light guided elastic traction',
    };
  }
  if (/extract|خلع/.test(hay)) {
    return {
      planText: isAr
        ? 'تنفيذ الخلع العلاجي المخطط واستثمار مسافته لحل الازدحام/البروز'
        : 'Execute planned therapeutic extractions & utilize space for alignment and retraction',
      strategyText: isAr
        ? `إحالة للخلع غير الراض، ربط ارتكاز خلفي Figure-8 (${anchorInfo})، وإغلاق مبرمج للمسافة على أسلاك SS`
        : `Atraumatic extraction referral, Figure-8 posterior anchorage consolidation (${anchorInfo}) & controlled space closure`,
    };
  }
  if (/missing|مفقود/.test(hay)) {
    return {
      planText: isAr
        ? 'إدارة مسافات الأسنان المفقودة (إغلاق تقويمي أو تهيئة مسافة تعويضية متناظرة)'
        : 'Manage edentulous/missing tooth space (orthodontic space closure vs prosthetic site preparation)',
      strategyText: isAr
        ? 'تعديل محاور الجذور المجاورة وتوازيها شعاعياً مع حفظ/إغلاق المسافة حسب الخطة المعتمدة'
        : 'Upright adjacent roots to radiographic parallelism & maintain/close space per approved plan',
    };
  }
  if (/caries|نخور|تسوس|gingiv|لث/.test(hay)) {
    return {
      planText: isAr
        ? 'استعادة الصحة اللثوية وترميم الآفات النخرية قبل وأثناء العلاج التقويمي'
        : 'Establish periodontal health & complete restorative caries control prior to/during bonding',
      strategyText: isAr
        ? 'إحالة تحفظية/لثوية، تقليح وتلميع، وبروتوكول عناية فموية مكثفة بالفلوريد'
        : 'Restorative/periodontal clearance, scaling & prophylaxis, and strict fluoride oral hygiene protocol',
    };
  }
  if (/مختلط|mixed|leeway|moyers|huckaba/.test(hay)) {
    return {
      planText: isAr
        ? 'إدارة المسافة في الإطباق المختلط وحفظ مسافة الانسياق (Leeway Space)'
        : 'Intercept mixed-dentition space deficiency & preserve Leeway space during transition',
      strategyText: isAr
        ? 'حافظ مسافة (قوس لساني LLA / حنكي Nance أو TPA) ومتابعة بزوغ الأنياب والضواحك الدائمة'
        : 'Lingual arch / Nance / TPA space maintenance & guided eruption supervision of permanent canines and premolars',
    };
  }
  if (prob.category === 'soft_tissue') {
    return {
      planText: isAr
        ? 'تحسين تناسق البروفايل الرخو وكفاءة إطباق الشفتين وجمالية قوس الابتسامة'
        : 'Harmonize soft-tissue lip profile, lip competence & consonant smile arc',
      strategyText: isAr
        ? 'ضبط موضع وميل القواطع العلوية والسفلية عمودياً وسهمياً وتحديد ارتفاع إلصاق الحاصرات بدقة'
        : 'Controlled sagittal/vertical incisor positioning & smile-arc-guided bracket placement heights',
    };
  }
  if (prob.category === 'functional') {
    return {
      planText: isAr
        ? 'تحقيق إطباق وظيفي مستقر خالٍ من التداخلات الإطباقية وحماية المفصل الفكي (TMJ)'
        : 'Establish stable functional occlusion free of interferences & protect TMJ comfort',
      strategyText: isAr
        ? 'قوى تقويمية خفيفة مستمرة، إلغاء التماس المبكر، ومراقبة حركة المفصل الفكي بكل زيارة'
        : 'Light continuous orthodontic forces, elimination of occlusal prematurities & routine TMJ monitoring',
    };
  }

  return {
    planText: isAr ? `معالجة وتصحيح: ${prob.title}` : `Address & correct: ${prob.title}`,
    strategyText: isAr
      ? `تطبيق بروتوكول الميكانيكا المعتمد (${bracketInfo}) والمتابعة السريرية المرحلية`
      : `Phased biomechanics via ${bracketInfo} & sequential clinical adjustments`,
  };
}

export interface CasePresentationExportOptions {
  patient: PatientCase;
  settings: ClinicSettings;
  lang: Language;
  slides: PresentationSlideConfig[];
  selectedMediaIds: string[];
  anonymize: boolean;
  excludeInternalNotes: boolean;
  approvedOnly?: boolean;
}

export async function buildCasePresentationPptx(
  options: CasePresentationExportOptions,
): Promise<{ pptx: PptxGenJS; filename: string; finality: DocumentFinalitySummary }> {
  const { settings, lang, slides, selectedMediaIds, anonymize } = options;
  const approvedOnly = options.approvedOnly ?? true;
  const excludeInternalNotes = anonymize || options.excludeInternalNotes;
  const finality = evaluateDocumentFinality(options.patient, approvedOnly, lang);
  const approvedScoped = approvedOnly
    ? filterCaseToOfficiallyApprovedOnly(options.patient, lang)
    : options.patient;
  const patient = anonymize ? scrubCaseForAnonymizedExport(approvedScoped).scrubbedPatient : approvedScoped;
  const isAr = lang === 'ar';
  const t = (ar: string, en: string) => (isAr ? ar : en);

  // Synchronize complete Problem List (Manual + Active Auto-Extracted from Diagnosis, Exam, Photo Analysis & Measurements)
  const syncedProblems =
    approvedOnly && !options.patient.diagnosis.approvedBy ? [] : syncAutoProblems(patient, lang).nextProblems;

  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE'; // 13.333 x 7.5 in
  pptx.rtlMode = isAr;
  pptx.author = patient.assignedDoctor || (isAr ? settings.clinicNameAr : settings.clinicNameEn);
  pptx.title = `${patient.caseNumber} - Orthodontic Case Presentation`;

  const imgCache = new Map<string, string | null>();
  const clinicTitle = isAr ? settings.clinicNameAr : settings.clinicNameEn;
  const patientNameDisplay = anonymize
    ? t(`حالة سريرية مجهّلة (${patient.caseNumber})`, `Anonymized Clinical Case (${patient.caseNumber})`)
    : isAr
    ? patient.fullName
    : patient.fullNameEn || patient.fullName;
  const ageStr = anonymize ? '—' : calcAgeText(patient.dateOfBirth, isAr);
  const sexStr = patient.gender === 'female' ? t('أنثى', 'Female') : t('ذكر', 'Male');
  const stageLabel = isAr ? STAGE_LABELS[patient.stage].ar : STAGE_LABELS[patient.stage].en;
  const finalityShort = finality.isOfficialFinal
    ? t('نسخة سريرية نهائية معتمدة', 'OFFICIAL FINAL')
    : t('مسودة غير نهائية', 'DRAFT — NOT FINAL');

  // Strict anonymization rule: NEVER include any clinical photographs or radiographs in an anonymized deck.
  // Do NOT fall back to patient.media when selectedMediaIds is explicitly empty.
  const chosenMedia = anonymize ? [] : patient.media.filter((m) => selectedMediaIds.includes(m.id));
  const mediaPool = anonymize ? [] : chosenMedia;

  const findMedia = (
    viewType: string,
    stagePref: Array<'T0' | 'T1' | 'T2' | 'T3'> = ['T0', 'T1', 'T2', 'T3'],
    linkedMediaId?: string,
  ): MediaRecord | undefined => {
    if (anonymize || mediaPool.length === 0) return undefined;
    if (linkedMediaId) {
      const linked = mediaPool.find((m) => m.id === linkedMediaId);
      if (linked) return linked;
    }
    for (const st of stagePref) {
      const m = mediaPool.find((x) => x.viewType === viewType && x.stage === st);
      if (m) return m;
    }
    return mediaPool.find((x) => x.viewType === viewType);
  };

  let slideCounter = 0;

  const tc = (text: string, cellOpts?: PptxGenJS.TableCellProps): PptxGenJS.TableCell => ({
    text,
    options: { fontFace: FONT, ...cellOpts },
  });
  const trRow = (...cells: string[]): PptxGenJS.TableRow => cells.map((c) => tc(c));

  const addHeaderFooter = (slide: PptxGenJS.Slide, title: string, sectionTag?: string) => {
    slideCounter++;
    slide.background = { color: C.bgLight };

    slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 13.333, h: 0.76, fill: { color: C.navy } });
    slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0.76, w: 13.333, h: 0.05, fill: { color: C.orange } });

    if (sectionTag) {
      slide.addText(sectionTag, {
        x: isAr ? 9.1 : 0.45,
        y: 0.11,
        w: 3.78,
        h: 0.22,
        fontSize: 8.8,
        bold: true,
        color: C.orange,
        fontFace: FONT,
        align: isAr ? 'right' : 'left',
      });
    }

    slide.addText(title, {
      x: isAr ? 3.8 : 0.45,
      y: sectionTag ? 0.32 : 0.16,
      w: 9.05,
      h: 0.4,
      fontSize: 17,
      bold: true,
      color: C.white,
      fontFace: FONT,
      align: isAr ? 'right' : 'left',
    });

    slide.addText(`${clinicTitle}  |  ${patient.caseNumber}`, {
      x: isAr ? 0.45 : 8.55,
      y: 0.23,
      w: 4.33,
      h: 0.34,
      fontSize: 9.2,
      color: C.slate400,
      fontFace: FONT,
      align: isAr ? 'left' : 'right',
    });

    slide.addShape(pptx.ShapeType.line, { x: 0.45, y: 7.14, w: 12.43, h: 0, line: { color: C.slate200, width: 0.75 } });
    slide.addText(`${finalityShort} · ${patientNameDisplay} · ${ageStr} · ${sexStr} · ${patient.assignedDoctor}`, {
      x: isAr ? 3.5 : 0.45,
      y: 7.18,
      w: 9.3,
      h: 0.24,
      fontSize: 8.5,
      color: finality.isOfficialFinal ? C.slate600 : C.amber,
      fontFace: FONT,
      align: isAr ? 'right' : 'left',
    });
    slide.addText(`${slideCounter}`, {
      x: isAr ? 0.45 : 12.1,
      y: 7.18,
      w: 0.78,
      h: 0.24,
      fontSize: 8.5,
      bold: true,
      color: C.navy,
      fontFace: FONT,
      align: isAr ? 'left' : 'right',
    });
  };

  const addDataUrlBox = (
    slide: PptxGenJS.Slide,
    b64: string | null,
    caption: string,
    rect: { x: number; y: number; w: number; h: number },
    darkMatte = false,
  ) => {
    slide.addShape(pptx.ShapeType.rect, {
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: rect.h,
      fill: { color: darkMatte ? C.slate900 : C.white },
      line: { color: darkMatte ? C.slate800 : C.slate200, width: 1 },
    });

    const capH = caption ? 0.28 : 0;
    const imgH = rect.h - capH;
    if (b64 && !anonymize) {
      slide.addImage({
        data: b64,
        x: rect.x + 0.04,
        y: rect.y + 0.04,
        w: rect.w - 0.08,
        h: imgH - 0.08,
        sizing: { type: 'contain', w: rect.w - 0.08, h: imgH - 0.08 },
      });
    } else {
      slide.addText(
        anonymize
          ? t('تم استبعاد الصورة لحماية الخصوصية (عرض مجهّل)', 'Clinical media omitted in anonymized export')
          : t('لا توجد صورة مرفقة', 'No Image Attached'),
        {
          x: rect.x + 0.1,
          y: rect.y + imgH / 2 - 0.18,
          w: rect.w - 0.2,
          h: 0.36,
          fontSize: 9.5,
          color: C.slate400,
          fontFace: FONT,
          align: 'center',
        },
      );
    }

    if (caption) {
      slide.addShape(pptx.ShapeType.rect, {
        x: rect.x,
        y: rect.y + rect.h - capH,
        w: rect.w,
        h: capH,
        fill: { color: darkMatte ? C.navy : C.slate100 },
      });
      slide.addText(caption, {
        x: rect.x + 0.05,
        y: rect.y + rect.h - capH + 0.02,
        w: rect.w - 0.1,
        h: capH - 0.04,
        fontSize: 8.6,
        bold: true,
        color: darkMatte ? C.white : C.slate800,
        fontFace: FONT,
        align: 'center',
      });
    }
  };

  const addPhotoBox = async (
    slide: PptxGenJS.Slide,
    media: MediaRecord | undefined,
    caption: string,
    rect: { x: number; y: number; w: number; h: number },
    darkMatte = false,
  ) => {
    if (anonymize || !media) {
      addDataUrlBox(slide, null, caption, rect, darkMatte);
      return;
    }
    const b64 = await renderMediaForSlide(media, imgCache, { anonymize: false, darkMatte });
    addDataUrlBox(slide, b64, caption, rect, darkMatte);
  };

  const getLatestAnalysis = (type: MeasurementAnalysis['analysisType'], viewMode?: string) => {
    const matches = patient.analyses.filter((a) => a.analysisType === type && (!viewMode || a.photoViewMode === viewMode));
    return matches[0];
  };

  const addTracedPhotoBox = async (
    slide: PptxGenJS.Slide,
    mode: PhotoModeId,
    fallbackViewType: string,
    caption: string,
    rect: { x: number; y: number; w: number; h: number },
    frontalVariant?: FrontalOverlayVariant,
  ) => {
    if (anonymize) {
      addDataUrlBox(slide, null, caption, rect, false);
      return;
    }
    const ana = getLatestAnalysis('photo_analysis', mode);
    const media = findMedia(fallbackViewType, ['T0', 'T1', 'T2', 'T3'], ana?.linkedMediaId);
    const hasLm = Boolean(ana?.landmarks && Object.keys(ana.landmarks).length > 0);
    const b64 = await renderPhotoAnalysisImage(media, mode, ana, imgCache, {
      anonymize: false,
      frontalVariant,
    });
    const badgeSuffix = hasLm ? (isAr ? ' [مرسومة]' : ' [Traced]') : '';
    addDataUrlBox(slide, b64, `${caption}${badgeSuffix}`, rect, hasLm);
  };

  const paginateRows = <T,>(items: T[], perPage: number): T[][] => {
    if (items.length === 0) return [];
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += perPage) {
      chunks.push(items.slice(i, i + perPage));
    }
    return chunks;
  };

  // ═════════════════════════════════════════════════════════════════════════════
  // ACADEMIC CASE CONFERENCE SLIDE ENGINE
  // ═════════════════════════════════════════════════════════════════════════════
  for (const cfg of slides.filter((s) => s.enabled)) {
    // ── 1. COVER SLIDE (PDF Slide 1) ──────────────────────────────────────────
    if (cfg.id === 'cover') {
      slideCounter++;
      const slide = pptx.addSlide();
      slide.background = { color: C.navy };
      slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 0.28, h: 7.5, fill: { color: C.orange } });
      slide.addShape(pptx.ShapeType.rect, { x: 0.28, y: 0, w: 0.1, h: 7.5, fill: { color: C.teal } });

      slide.addText(clinicTitle.toUpperCase(), {
        x: 0.9,
        y: 0.85,
        w: 11.5,
        h: 0.4,
        fontSize: 13,
        bold: true,
        color: C.orange,
        fontFace: FONT,
        align: isAr ? 'right' : 'left',
      });

      slide.addText(
        t('عرض الحالة السريرية لتقويم الأسنان', 'CLINICAL ORTHODONTIC CASE PRESENTATION'),
        {
          x: 0.9,
          y: 1.4,
          w: 11.5,
          h: 1.05,
          fontSize: 31,
          bold: true,
          color: C.white,
          fontFace: FONT,
          align: isAr ? 'right' : 'left',
        },
      );

      slide.addText(
        t(
          'المقابلة · الفحص السريري · تحليل الصور والأشعة المرسومة · تحاليل السيفالو والأسنان · قائمة المشكلات · الخطة والبيوميكانيك · الجلسات',
          'Interview · Clinical Exam · Traced Photo & Ceph Analyses · Dental & Cast Suite · Problem List · Treatment Plan & Biomechanics · Progress',
        ),
        {
          x: 0.9,
          y: 2.45,
          w: 11.5,
          h: 0.45,
          fontSize: 12.2,
          color: C.tealLight,
          fontFace: FONT,
          align: isAr ? 'right' : 'left',
        },
      );

      slide.addShape(pptx.ShapeType.rect, {
        x: 0.9,
        y: 3.25,
        w: 11.5,
        h: 2.4,
        fill: { color: C.navyDark },
        line: { color: C.teal, width: 1.5 },
      });

      slide.addText(patientNameDisplay, {
        x: 1.25,
        y: 3.5,
        w: 10.8,
        h: 0.55,
        fontSize: 24,
        bold: true,
        color: C.white,
        fontFace: FONT,
        align: isAr ? 'right' : 'left',
      });

      const metaLine = [
        `${t('رقم الملف', 'Case ID')}: ${patient.caseNumber}`,
        `${t('العمر / الجنس', 'Age / Sex')}: ${ageStr} / ${sexStr}`,
        `${t('المرحلة الحالية', 'Stage')}: ${stageLabel}`,
      ].join('    |    ');

      // Explicit Draft vs Official Final status banner on cover slide
      slide.addShape(pptx.ShapeType.rect, {
        x: 0.9,
        y: 5.95,
        w: 11.5,
        h: 0.45,
        fill: { color: finality.isOfficialFinal ? C.emerald : C.amber },
      });
      slide.addText(
        `${isAr ? finality.bannerAr : finality.bannerEn}${anonymize ? `  |  ${t('عرض مجهّل بدون صور', 'ANONYMIZED — NO MEDIA')}` : ''}`,
        {
          x: 1.05,
          y: 6.02,
          w: 11.2,
          h: 0.3,
          fontSize: 10.5,
          bold: true,
          color: C.white,
          fontFace: FONT,
          align: isAr ? 'right' : 'left',
        },
      );

      slide.addText(metaLine, {
        x: 1.25,
        y: 4.15,
        w: 10.8,
        h: 0.35,
        fontSize: 12,
        color: C.slate400,
        fontFace: FONT,
        align: isAr ? 'right' : 'left',
      });

      const diagSummary = [
        patient.diagnosis.skeletalClass && `${t('الهيكلي', 'Skeletal')}: ${patient.diagnosis.skeletalClass}`,
        patient.diagnosis.dentalClass && `${t('السني', 'Dental')}: ${patient.diagnosis.dentalClass}`,
        patient.diagnosis.verticalPattern && `${t('العمودي', 'Vertical')}: ${patient.diagnosis.verticalPattern}`,
      ]
        .filter(Boolean)
        .join('   ·   ');

      if (diagSummary) {
        slide.addText(diagSummary, {
          x: 1.25,
          y: 4.68,
          w: 10.8,
          h: 0.45,
          fontSize: 11.5,
          bold: true,
          color: C.orange,
          fontFace: FONT,
          align: isAr ? 'right' : 'left',
        });
      }

      slide.addText(
        `${t('مقدّم الحالة / الطبيب المعالج', 'Presenter / Attending Orthodontist')}: ${patient.assignedDoctor}     ·     ${t('تاريخ العرض', 'Date')}: ${clinicTodayYmd()}`,
        {
          x: 0.9,
          y: 6.35,
          w: 11.5,
          h: 0.4,
          fontSize: 12,
          color: C.slate200,
          fontFace: FONT,
          align: isAr ? 'right' : 'left',
        },
      );
    }

    // ── 2. I. INTERVIEW & QUESTIONNAIRE (PDF Slide 2) ─────────────────────────
    if (cfg.id === 'interview') {
      const slide = pptx.addSlide();
      addHeaderFooter(
        slide,
        t('أولاً: المقابلة السريرية واستبيان المريض (Interview)', 'I. Interview & Patient Questionnaire'),
        t('القسم الأول · التاريخ الطبي والسني', 'SECTION I · INTERVIEW & HISTORY'),
      );

      slide.addShape(pptx.ShapeType.rect, {
        x: 0.45,
        y: 0.96,
        w: 12.43,
        h: 0.68,
        fill: { color: C.white },
        line: { color: C.slate200, width: 1 },
      });
      slide.addText(
        `${t('اسم المريض', 'Name')}: ${patientNameDisplay}    |    ${t('العمر / الجنس', 'Age / Sex')}: ${ageStr} / ${sexStr}    |    ${t('تاريخ الميلاد', 'DOB')}: ${anonymize ? '—' : patient.dateOfBirth || '—'}    |    ${t('الإحالة', 'Referral')}: ${anonymize ? '—' : patient.referralSource || '—'}`,
        {
          x: 0.65,
          y: 1.1,
          w: 12.0,
          h: 0.4,
          fontSize: 11,
          bold: true,
          color: C.navy,
          fontFace: FONT,
          align: isAr ? 'right' : 'left',
        },
      );

      slide.addShape(pptx.ShapeType.rect, {
        x: 0.45,
        y: 1.8,
        w: 4.5,
        h: 5.12,
        fill: { color: C.tealBg },
        line: { color: C.teal, width: 1.2 },
      });
      slide.addText(t('الشكوى الرئيسية (Chief Complaint)', 'Chief Complaint (Patient Words)'), {
        x: 0.65,
        y: 1.96,
        w: 4.1,
        h: 0.35,
        fontSize: 12,
        bold: true,
        color: C.teal,
        fontFace: FONT,
        align: isAr ? 'right' : 'left',
      });
      slide.addText(`"${patient.chiefComplaintPatientWords || '—'}"`, {
        x: 0.65,
        y: 2.38,
        w: 4.1,
        h: 1.9,
        fontSize: 12,
        italic: true,
        color: C.slate900,
        fontFace: FONT,
        valign: 'top',
        align: isAr ? 'right' : 'left',
      });

      slide.addShape(pptx.ShapeType.line, { x: 0.65, y: 4.42, w: 4.1, h: 0, line: { color: C.tealLight, width: 1 } });
      slide.addText(t('توقعات المريض ودافعه للعلاج', 'Patient Expectations & Motivation'), {
        x: 0.65,
        y: 4.56,
        w: 4.1,
        h: 0.35,
        fontSize: 11.5,
        bold: true,
        color: C.navy,
        fontFace: FONT,
        align: isAr ? 'right' : 'left',
      });
      slide.addText(patient.patientExpectations || '—', {
        x: 0.65,
        y: 4.95,
        w: 4.1,
        h: 1.8,
        fontSize: 10.8,
        color: C.slate800,
        fontFace: FONT,
        valign: 'top',
        align: isAr ? 'right' : 'left',
      });

      const q = patient.questionnaire;
      const qRows: PptxGenJS.TableRow[] = [
        [
          tc(t('المحور السريري', 'Interview Domain'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('التفاصيل المسجلة', 'Recorded History'), { bold: true, fill: { color: C.navy }, color: C.white }),
        ],
        trRow(t('التاريخ الطبي العام (Medical History)', 'Medical History'), formatTriState(q.medicalHistory, isAr)),
        trRow(t('التاريخ السني (Dental History)', 'Dental History'), formatTriState(q.dentalHistory, isAr)),
        trRow(t('الأدوية الحالية (Medications)', 'Current Medications'), formatTriState(q.medications, isAr)),
        trRow(t('الحساسية الدوائية / المعدنية (Allergies)', 'Allergies (Latex / Nickel / Meds)'), formatTriState(q.allergies, isAr)),
        trRow(t('علاج تقويمي سابق / عائلي', 'Previous / Family Orthodontics'), formatTriState(q.previousOrtho, isAr)),
        trRow(t('العادات الفموية (Oral Habits)', 'Oral Habits'), formatTriState(q.oralHabits, isAr)),
        trRow(t('الوظيفة والمفصل الصدغي (TMJ / Function)', 'Functional & TMJ History'), formatTriState(q.functionalComplaints, isAr)),
        ...q.customFields.slice(0, 2).map((cf) => trRow(isAr ? cf.labelAr : cf.labelEn, formatTriState(cf.field, isAr))),
      ];

      slide.addTable(qRows, {
        x: 5.15,
        y: 1.8,
        w: 7.73,
        colW: [2.85, 4.88],
        fontSize: 10.2,
        fontFace: FONT,
        color: C.slate900,
        fill: { color: C.white },
        border: { pt: 0.5, color: C.slate200 },
        valign: 'middle',
      });
    }

    // ── 3. INITIAL DIAGNOSTIC RECORDS MONTAGE (PDF Slide 3) ───────────────────
    if (cfg.id === 'montage') {
      const slide = pptx.addSlide();
      addHeaderFooter(
        slide,
        t('مجمع السجلات الفوتوغرافية الأولية (Pre-Treatment Montage T0)', 'Initial Clinical Photographs Montage (Pre-Treatment T0)'),
        t('السجلات التشخيصية · الترتيب القياسي', 'INITIAL RECORDS MONTAGE'),
      );

      const eoFrontal = findMedia('extraoral_frontal');
      const eoSmile = findMedia('extraoral_smile');
      const eoProfile = findMedia('extraoral_profile');
      const ioUpper = findMedia('intraoral_upper');
      const ioLower = findMedia('intraoral_lower');
      const ioRight = findMedia('intraoral_right');
      const ioFront = findMedia('intraoral_frontal');
      const ioLeft = findMedia('intraoral_left');

      // Top Row: Frontal Rest | Frontal Smile | Lateral Profile + Case Plaque (matching PDF Slide 3)
      await addPhotoBox(slide, eoFrontal, t('وجهي أمامي (Frontal)', 'Frontal at Rest'), { x: 0.45, y: 0.96, w: 2.95, h: 2.78 });
      await addPhotoBox(slide, eoSmile, t('الابتسامة (Smile)', 'Frontal Smile'), { x: 3.55, y: 0.96, w: 2.95, h: 2.78 });
      await addPhotoBox(slide, eoProfile, t('بروفايل جانبي (Profile)', 'Lateral Profile'), { x: 6.65, y: 0.96, w: 2.95, h: 2.78 });

      slide.addShape(pptx.ShapeType.rect, {
        x: 9.75,
        y: 0.96,
        w: 3.13,
        h: 2.78,
        fill: { color: C.navy },
        line: { color: C.orange, width: 1.5 },
      });
      slide.addText(
        `${patientNameDisplay}\n${ageStr} · ${sexStr}\n${patient.caseNumber}\n\n${t('الطبيب المعالج:', 'Clinician:')}\n${patient.assignedDoctor}\n\n${patient.diagnosis.skeletalClass || ''}\n${patient.diagnosis.dentalClass || ''}`,
        {
          x: 9.92,
          y: 1.08,
          w: 2.8,
          h: 2.54,
          fontSize: 10,
          color: C.white,
          fontFace: FONT,
          valign: 'top',
          align: isAr ? 'right' : 'left',
        },
      );

      // Bottom Row: Right Buccal | Frontal Occlusion | Left Buccal | Upper Occlusal | Lower Occlusal
      const ioW = 2.38;
      const gap = 0.13;
      const startX = 0.45;
      await addPhotoBox(slide, ioRight, t('جانبي أيمن (Right)', 'Right Buccal'), { x: startX, y: 3.9, w: ioW, h: 3.04 });
      await addPhotoBox(slide, ioFront, t('أمامي (Frontal)', 'Intraoral Frontal'), { x: startX + (ioW + gap) * 1, y: 3.9, w: ioW, h: 3.04 });
      await addPhotoBox(slide, ioLeft, t('جانبي أيسر (Left)', 'Left Buccal'), { x: startX + (ioW + gap) * 2, y: 3.9, w: ioW, h: 3.04 });
      await addPhotoBox(slide, ioUpper, t('إطباقي علوي (Upper)', 'Maxillary Occlusal'), { x: startX + (ioW + gap) * 3, y: 3.9, w: ioW, h: 3.04 });
      await addPhotoBox(slide, ioLower, t('إطباقي سفلي (Lower)', 'Mandibular Occlusal'), { x: startX + (ioW + gap) * 4, y: 3.9, w: ioW, h: 3.04 });
    }

    // ── 4. II. EXTRAORAL: OVERVIEW + TRACED PROFILE + TRACED SMILE (PDF Slides 4, 5, 6) ──
    if (cfg.id === 'extraoral_profile_smile') {
      const eo = patient.clinicalExam.extraoral;
      const io = patient.clinicalExam.intraoral;

      // Slide 4A: 3 Extraoral Overview with Traced Lines + General Evaluation (PDF Slide 4)
      const slideOv = pptx.addSlide();
      addHeaderFooter(
        slideOv,
        t('ثانياً: الفحص السريري خارج الفم — نظرة شاملة', 'II. Clinical Examination — Extraoral Overview'),
        t('القسم الثاني · خارج الفم (نظرة عامة)', 'SECTION II · EXTRAORAL OVERVIEW'),
      );

      await addTracedPhotoBox(slideOv, 'frontal', 'extraoral_frontal', t('الأمامي (Frontal)', 'Frontal View'), { x: 0.45, y: 0.96, w: 3.98, h: 3.85 }, 'overview');
      await addTracedPhotoBox(slideOv, 'smile', 'extraoral_smile', t('الابتسامة (Smile)', 'Smile View'), { x: 4.67, y: 0.96, w: 3.98, h: 3.85 });
      await addTracedPhotoBox(slideOv, 'profile', 'extraoral_profile', t('البروفايل (Profile)', 'Lateral Profile'), { x: 8.89, y: 0.96, w: 3.98, h: 3.85 });

      slideOv.addShape(pptx.ShapeType.rect, {
        x: 0.45,
        y: 4.98,
        w: 12.43,
        h: 1.98,
        fill: { color: C.white },
        line: { color: C.teal, width: 1.2 },
      });
      const ovSummary = [
        `• ${t('تناظر الوجه (Symmetry):', 'Facial Symmetry:')} ${formatExamField(eo.symmetry, isAr)}   |   ${t('النسب العمودية:', 'Facial Proportions:')} ${formatExamField(eo.facialProportions, isAr)}`,
        `• ${t('البروفايل الجانبي (Profile):', 'Facial Profile:')} ${formatExamField(eo.profile, isAr)}   |   ${t('كفاءة الشفتين:', 'Lip Competence:')} ${formatExamField(eo.lipCompetence, isAr)}`,
        `• ${t('قوس الابتسامة واللثة:', 'Smile Arc & Gingiva:')} ${formatExamField(eo.smileArc, isAr)} · ${formatExamField(eo.gingivalDisplay, isAr)}`,
        `• ${t('المفصل الفكي الصدغي (TMJ):', 'TMJ Assessment:')} ${formatExamField(eo.tmjFunction, isAr)}`,
      ].join('\n');
      slideOv.addText(ovSummary, {
        x: 0.68,
        y: 5.1,
        w: 12.0,
        h: 1.75,
        fontSize: 10.5,
        color: C.slate900,
        fontFace: FONT,
        valign: 'middle',
        align: isAr ? 'right' : 'left',
      });

      // Slide 4B: Traced Lateral Profile Photo + Profile Analysis Metrics (PDF Slide 5)
      const slideProf = pptx.addSlide();
      addHeaderFooter(
        slideProf,
        t('ثانياً: تحليل البروفايل الجانبي والأنسجة الرخوة (مع الرسم)', 'II. Clinical Examination — Lateral Profile Photogrammetry'),
        t('تحليل الصور خارج الفم · البروفايل', 'EXTRAORAL PHOTO ANALYSIS · PROFILE'),
      );

      await addTracedPhotoBox(
        slideProf,
        'profile',
        'extraoral_profile',
        t('تحليل البروفايل المرسوم (G–Sn–Pog′ / E-Line / NLA)', 'Traced Lateral Profile Analysis'),
        { x: 0.45, y: 0.96, w: 4.35, h: 5.98 },
      );

      const profAna = getLatestAnalysis('photo_analysis', 'profile');
      const profRows: PptxGenJS.TableRow[] = [
        [
          tc(t('معيار تحليل البروفايل', 'Profile Parameter / Metric'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('القيمة / الملاحظة', 'Value / Clinical Finding'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('المعيار / التفسير', 'Norm / Interpretation'), { bold: true, fill: { color: C.navy }, color: C.white }),
        ],
        trRow(t('تقييم البروفايل السريري', 'Clinical Facial Profile'), formatExamField(eo.profile, isAr), t('تقييم سريري مباشر', 'Clinical Exam')),
        trRow(t('كفاءة وإطباق الشفتين', 'Lip Competence & Posture'), formatExamField(eo.lipCompetence, isAr), t('استرخاء بدون إجهاد ذقني', 'Relaxed closure')),
        ...(profAna?.metrics ?? []).map((m) =>
          trRow(
            isAr ? m.labelAr : m.labelEn,
            m.value !== null ? `${m.value} ${m.unit}` : '—',
            `${m.normRange} · ${m.interpretation}`,
          ),
        ),
      ];

      slideProf.addTable(profRows, {
        x: 5.0,
        y: 0.96,
        w: 7.88,
        colW: [2.75, 2.35, 2.78],
        fontSize: 10,
        fontFace: FONT,
        color: C.slate900,
        fill: { color: C.white },
        border: { pt: 0.5, color: C.slate200 },
        valign: 'middle',
      });

      if (!excludeInternalNotes && eo.notes?.trim()) {
        slideProf.addShape(pptx.ShapeType.rect, {
          x: 5.0,
          y: 5.55,
          w: 7.88,
          h: 1.38,
          fill: { color: C.tealBg },
          line: { color: C.teal, width: 1 },
        });
        slideProf.addText(`${t('ملاحظات سريرية على البروفايل:', 'Clinical Profile Notes:')}\n${eo.notes}`, {
          x: 5.18,
          y: 5.65,
          w: 7.5,
          h: 1.2,
          fontSize: 9.8,
          color: C.slate900,
          fontFace: FONT,
          valign: 'top',
          align: isAr ? 'right' : 'left',
        });
      }

      // Slide 4C: Traced Smile & Midline Photo + Smile Photogrammetry Metrics (PDF Slide 6)
      const slideSmile = pptx.addSlide();
      addHeaderFooter(
        slideSmile,
        t('ثانياً: تحليل الابتسامة والخط المتوسط (مع الرسم)', 'II. Clinical Examination — Smile & Midline Analysis'),
        t('تحليل الصور خارج الفم · الابتسامة', 'EXTRAORAL PHOTO ANALYSIS · SMILE'),
      );

      await addTracedPhotoBox(
        slideSmile,
        'smile',
        'extraoral_smile',
        t('تحليل قوس الابتسامة والممر الشدقي والخط المتوسط', 'Traced Smile Arc, Buccal Corridor & Midline'),
        { x: 0.45, y: 0.96, w: 4.55, h: 5.98 },
      );

      const smileAna = getLatestAnalysis('photo_analysis', 'smile');
      const smileRows: PptxGenJS.TableRow[] = [
        [
          tc(t('معيار تحليل الابتسامة', 'Smile & Midline Parameter'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('النتيجة / القيمة', 'Measured / Recorded'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('المعيار / التفسير', 'Norm / Assessment'), { bold: true, fill: { color: C.navy }, color: C.white }),
        ],
        trRow(t('الخط المتوسط العلوي (Upper Midline)', 'Upper Dental Midline'), formatExamField(io.midlineUpper, isAr), t('منطبق على النثرة الوجهية', 'Coincident with Philtrum')),
        trRow(t('الخط المتوسط السفلي (Lower Midline)', 'Lower Dental Midline'), formatExamField(io.midlineLower, isAr), t('منطبق على العلوي والوجهي', 'Coincident with Upper')),
        trRow(t('قوس الابتسامة (Smile Arc)', 'Smile Arc Curvature'), formatExamField(eo.smileArc, isAr), t('موازٍ لانحناء الشفة السفلى', 'Consonant with lower lip')),
        trRow(t('الظهور اللثوي والقواطع', 'Gingival & Incisor Display'), formatExamField(eo.gingivalDisplay, isAr), '0 – 2.5 mm'),
        ...(smileAna?.metrics ?? []).map((m) =>
          trRow(
            isAr ? m.labelAr : m.labelEn,
            m.value !== null ? `${m.value} ${m.unit}` : '—',
            `${m.normRange} · ${m.interpretation}`,
          ),
        ),
      ];

      slideSmile.addTable(smileRows.slice(0, 10), {
        x: 5.2,
        y: 0.96,
        w: 7.68,
        colW: [2.7, 2.25, 2.73],
        fontSize: 9.8,
        fontFace: FONT,
        color: C.slate900,
        fill: { color: C.white },
        border: { pt: 0.5, color: C.slate200 },
        valign: 'middle',
      });
    }

    // ── 5. II. EXTRAORAL PROPORTIONS: RULE OF FIFTHS & FACIAL THIRDS (PDF Slides 7 & 8) ──
    if (cfg.id === 'extraoral_proportions') {
      const eo = patient.clinicalExam.extraoral;
      const frontAna = getLatestAnalysis('photo_analysis', 'frontal');
      const getFrontVal = (key: string) => {
        const m = frontAna?.metrics.find((x) => x.key === key);
        return m && m.value !== null ? `${m.value} ${m.unit} (${m.interpretation})` : null;
      };

      // Slide 5A: Transverse Facial Proportions — Rule of Fifths (PDF Slide 7)
      const slideFifths = pptx.addSlide();
      addHeaderFooter(
        slideFifths,
        t('ثانياً: التناسب العرضي للوجه — قاعدة الأخماس (Rule of Fifths)', 'II. Transverse Facial Proportions — Rule of Fifths'),
        t('تحليل الصورة الأمامية · الأخماس والتناظر', 'EXTRAORAL ANALYSIS · RULE OF FIFTHS'),
      );

      await addTracedPhotoBox(
        slideFifths,
        'frontal',
        'extraoral_frontal',
        t('خطوط الأخماس الوجهية وتوازي الحدقتين والشفتين', 'Traced Rule of Fifths & Transverse Symmetry'),
        { x: 0.45, y: 0.96, w: 4.35, h: 5.98 },
        'fifths',
      );

      const fifthsRows: PptxGenJS.TableRow[] = [
        [
          tc(t('معيار التناسب العرضي', 'Transverse Proportion Domain'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('التقييم السريري والفوتوغرافي', 'Clinical & Photogrammetric Evaluation'), { bold: true, fill: { color: C.navy }, color: C.white }),
        ],
        trRow(t('التناظر الوجهي العام (Symmetry)', 'Overall Facial Symmetry'), formatExamField(eo.symmetry, isAr)),
        trRow(
          t('الخُمس المركزي (جناحي الأنف / الموقين)', 'Central Fifth (Alar Base vs Intercanthal)'),
          getFrontVal('ALAR_TO_CH_RATIO') || t('يقارن عرض قاعدة الأنف بالمسافة بين الموقين الأنسيين', 'Alar base width evaluated against medial canthi'),
        ),
        trRow(
          t('الأخماس الإنسية (زوايا الفم / القزحية)', 'Medial Fifths (Oral Commissures vs Limbus)'),
          t('تقييم محاذاة صواري الفم (ChR–ChL) مع الحافة الإنسية للقزحية', 'Oral commissures evaluated relative to medial limbus of eyes'),
        ),
        trRow(
          t('توازي خط الشفتين مع الحدقتين (Cant)', 'Interpupillary vs Commissure Plane Cant'),
          getFrontVal('COMMISSURE_CANT') || t('ضمن التوازي الطبيعي سريرياً (0°–2°)', 'Within normal transverse parallelism (0°–2°)'),
        ),
        trRow(
          t('انحراف الخط المتوسط السني للوجهي', 'Dental-to-Facial Midline Offset'),
          getFrontVal('MIDLINE_SHIFT_PHOTO') || formatExamField(patient.clinicalExam.intraoral.midlineUpper, isAr),
        ),
      ];

      slideFifths.addTable(fifthsRows, {
        x: 5.0,
        y: 0.96,
        w: 7.88,
        colW: [3.1, 4.78],
        fontSize: 10.2,
        fontFace: FONT,
        color: C.slate900,
        fill: { color: C.white },
        border: { pt: 0.5, color: C.slate200 },
        valign: 'middle',
      });

      // Slide 5B: Vertical Facial Thirds & Lower-Third Lip Ratio (PDF Slide 8)
      const slideThirds = pptx.addSlide();
      addHeaderFooter(
        slideThirds,
        t('ثانياً: الأثلاث العمودية للوجه ونسبة الشفتين والذقن', 'II. Vertical Facial Thirds & Lower-Third Lip Proportions'),
        t('تحليل الصورة الأمامية · الأثلاث العمودية', 'EXTRAORAL ANALYSIS · VERTICAL THIRDS'),
      );

      await addTracedPhotoBox(
        slideThirds,
        'frontal',
        'extraoral_frontal',
        t('الأثلاث العمودية (Tr–G–Sn–Me′) ونسبة الشفة والذقن', 'Traced Vertical Thirds (Tr–G–Sn–Me′) & Lip Subdivision'),
        { x: 0.45, y: 0.96, w: 4.35, h: 5.98 },
        'thirds',
      );

      const thirdsRows: PptxGenJS.TableRow[] = [
        [
          tc(t('الثلث / النسبة العمودية', 'Vertical Facial Segment'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('القياس / التقييم السريري', 'Measured Ratio & Clinical Finding'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('المعيار القياسي', 'Standard Norm'), { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
        ],
        trRow(t('التقييم العام للأثلاث العمودية', 'Clinical Vertical Proportions'), formatExamField(eo.facialProportions, isAr), '1 : 1 : 1'),
        trRow(
          t('الثلث الوجهي العلوي (Tr – G)', 'Upper Facial Third (Trichion – Glabella)'),
          getFrontVal('FACIAL_UPPER_THIRD') || '≈ 33.3%',
          '30% – 36%',
        ),
        trRow(
          t('الثلث الوجهي المتوسط (G – Sn)', 'Middle Facial Third (Glabella – Subnasale)'),
          getFrontVal('FACIAL_MID_THIRD') || '≈ 33.3%',
          '30% – 36%',
        ),
        trRow(
          t('الثلث الوجهي السفلي (Sn – Me′)', 'Lower Facial Third (Subnasale – Soft Menton)'),
          getFrontVal('FACIAL_LOWER_THIRD') || '≈ 33.3%',
          '30% – 36%',
        ),
        trRow(
          t('تقسيم الثلث السفلي (الشفة العليا : السفلى والذقن)', 'Lower Third: Upper Lip (Sn–Stms) : Lower Lip & Chin (Stmi–Me′)'),
          formatExamField(eo.lipCompetence, isAr),
          '1/3 (33%) : 2/3 (67%)',
        ),
      ];

      slideThirds.addTable(thirdsRows, {
        x: 5.0,
        y: 0.96,
        w: 7.88,
        colW: [3.15, 3.28, 1.45],
        fontSize: 10.2,
        fontFace: FONT,
        color: C.slate900,
        fill: { color: C.white },
        border: { pt: 0.5, color: C.slate200 },
        valign: 'middle',
      });
    }

    // ── 6. II. INTRAORAL PHOTOS & TRACED INTRAORAL PHOTO ANALYSES (PDF Slides 9, 10, 11) ──
    if (cfg.id === 'intraoral_exam') {
      const io = patient.clinicalExam.intraoral;
      const fdiEntries = Object.values(patient.clinicalExam.fdiChart || {});

      // Slide 6A: 5 Intraoral Photos Composite WITH Traced Guide Lines (PDF Slide 9)
      const slideIoComp = pptx.addSlide();
      addHeaderFooter(
        slideIoComp,
        t('ثانياً: الفحص داخل الفم — الصور الخمس مع خطوط التحليل', 'II. Intraoral Examination — 5-View Traced Photographic Composite'),
        t('القسم الثاني · صور داخل الفم وتحليلها', 'SECTION II · TRACED INTRAORAL COMPOSITE'),
      );

      await addTracedPhotoBox(slideIoComp, 'intraoral_right', 'intraoral_right', t('الإطباق الأيمن (Right Buccal)', 'Right Buccal Occlusion'), { x: 0.45, y: 0.96, w: 3.98, h: 2.92 });
      await addTracedPhotoBox(slideIoComp, 'intraoral_frontal', 'intraoral_frontal', t('الإطباق الأمامي (Frontal)', 'Frontal Occlusion'), { x: 4.67, y: 0.96, w: 3.98, h: 2.92 });
      await addTracedPhotoBox(slideIoComp, 'intraoral_left', 'intraoral_left', t('الإطباق الأيسر (Left Buccal)', 'Left Buccal Occlusion'), { x: 8.89, y: 0.96, w: 3.98, h: 2.92 });
      await addTracedPhotoBox(slideIoComp, 'intraoral_upper', 'intraoral_upper', t('القوس العلوي الإطباقي (Upper Arch)', 'Maxillary Occlusal Arch'), { x: 2.0, y: 4.04, w: 4.45, h: 2.94 });
      await addTracedPhotoBox(slideIoComp, 'intraoral_lower', 'intraoral_lower', t('القوس السفلي الإطباقي (Lower Arch)', 'Mandibular Occlusal Arch'), { x: 6.88, y: 4.04, w: 4.45, h: 2.94 });

      // Slide 6B: Maxillary & Mandibular Occlusal Arch Analysis (PDF Slide 10)
      const slideArch = pptx.addSlide();
      addHeaderFooter(
        slideArch,
        t('ثانياً: تحليل القوس العلوي والسفلي الفوتوغرافي والسريري', 'II. Maxillary & Mandibular Occlusal Arch Evaluation'),
        t('تحليل الصور داخل الفم · الأقواس الإطباقية', 'INTRAORAL PHOTO ANALYSIS · OCCLUSAL ARCHES'),
      );

      await addTracedPhotoBox(slideArch, 'intraoral_upper', 'intraoral_upper', t('القوس العلوي المرسوم (3-3 / 4-4 / 6-6)', 'Traced Maxillary Arch'), { x: 0.45, y: 0.96, w: 4.1, h: 2.92 });
      await addTracedPhotoBox(slideArch, 'intraoral_lower', 'intraoral_lower', t('القوس السفلي المرسوم (3-3 / 4-4 / 6-6)', 'Traced Mandibular Arch'), { x: 0.45, y: 4.04, w: 4.1, h: 2.92 });

      const uOccAna = getLatestAnalysis('photo_analysis', 'intraoral_upper');
      const lOccAna = getLatestAnalysis('photo_analysis', 'intraoral_lower');
      const getOccPair = (key: string) => {
        const um = uOccAna?.metrics.find((x) => x.key === key);
        const lm = lOccAna?.metrics.find((x) => x.key === key);
        if ((!um || um.value === null) && (!lm || lm.value === null)) return null;
        return {
          u: um && um.value !== null ? `${um.value} ${um.unit}` : '—',
          l: lm && lm.value !== null ? `${lm.value} ${lm.unit}` : '—',
        };
      };

      const missingList = fdiEntries.filter((e) => e.status === 'missing').map((e) => `#${e.fdi}`).join(', ') || t('لا يوجد', 'None');
      const cariesRestored = fdiEntries
        .filter((e) => e.status === 'caries' || e.status === 'restored' || e.status === 'extract_planned' || e.status === 'impacted')
        .map((e) => `#${e.fdi} (${isAr ? TOOTH_STATUS_STYLE[e.status].labelAr : TOOTH_STATUS_STYLE[e.status].labelEn})`)
        .slice(0, 5)
        .join(' · ') || t('سليمة سريرياً', 'Intact / Sound');

      const archRows: PptxGenJS.TableRow[] = [
        [
          tc(t('معيار القوس السني', 'Occlusal Arch Parameter'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('القوس العلوي (Maxillary)', 'Maxillary Arch (Upper)'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('القوس السفلي (Mandibular)', 'Mandibular Arch (Lower)'), { bold: true, fill: { color: C.navy }, color: C.white }),
        ],
        trRow(t('شكل القوس وتناظره', 'Arch Form & Symmetry'), formatExamField(io.archFormUpper, isAr), formatExamField(io.archFormLower, isAr)),
        trRow(t('الازدحام / الفراغات السريرية', 'Clinical Crowding / Spacing'), formatExamField(io.crowdingUpper, isAr), formatExamField(io.crowdingLower, isAr)),
        trRow(t('حالة اللثة ومرحلة الإطباق', 'Gingival Health & Stage'), formatExamField(io.gingivalHealth, isAr), formatExamField(io.dentitionStage, isAr)),
        trRow(t('أسنان مفقودة / حالات خاصة', 'Missing / Special Teeth (FDI)'), missingList, cariesRestored),
      ];

      const occMetricKeys: Array<{ key: string; ar: string; en: string }> = [
        { key: 'OCC_INTERCANINE_W', ar: 'العرض بين الأنياب بالصورة (3–3)', en: 'Photo Intercanine Width (3–3)' },
        { key: 'OCC_INTERPREMOLAR_W', ar: 'العرض بين الضواحك بالصورة (4–4)', en: 'Photo Interpremolar Width (4–4)' },
        { key: 'OCC_INTERMOLAR_W', ar: 'العرض بين الأضراس بالصورة (6–6)', en: 'Photo Intermolar Width (6–6)' },
        { key: 'OCC_ARCH_DEPTH', ar: 'عمق القوس الإطباقي بالصورة', en: 'Photo Anterior Arch Depth' },
        { key: 'OCC_ARCH_RATIO', ar: 'مؤشر شكل القوس (3–3 / 6–6 %)', en: 'Arch Form Ratio (3–3 / 6–6 %)' },
        { key: 'OCC_TRANSVERSE_SYMMETRY', ar: 'التناظر العرضي يمين/يسار (%)', en: 'Transverse Asymmetry (%)' },
      ];
      for (const mk of occMetricKeys) {
        const pair = getOccPair(mk.key);
        if (pair) {
          archRows.push(trRow(isAr ? mk.ar : mk.en, pair.u, pair.l));
        }
      }

      slideArch.addTable(archRows, {
        x: 4.75,
        y: 0.96,
        w: 8.13,
        colW: [2.83, 2.65, 2.65],
        fontSize: 9.6,
        fontFace: FONT,
        color: C.slate900,
        fill: { color: C.white },
        border: { pt: 0.5, color: C.slate200 },
        valign: 'middle',
      });

      // Slide 6C: Sagittal & Frontal Occlusion (Right Buccal / Frontal / Left Buccal + Photo Metrics — PDF Slide 11)
      const slideOcc = pptx.addSlide();
      addHeaderFooter(
        slideOcc,
        t('ثانياً: تحليل الإطباق السهمي والأمامي (الأنياب، الأرحاء، Overjet / Overbite)', 'II. Sagittal & Frontal Occlusal Analysis (Traced Buccal & Frontal Views)'),
        t('تحليل الصور داخل الفم · الإطباق السهمي والأمامي', 'INTRAORAL PHOTO ANALYSIS · OCCLUSION'),
      );

      await addTracedPhotoBox(slideOcc, 'intraoral_right', 'intraoral_right', t('الجانب الأيمن المرسوم', 'Traced Right Buccal'), { x: 0.45, y: 0.94, w: 3.98, h: 2.38 });
      await addTracedPhotoBox(slideOcc, 'intraoral_frontal', 'intraoral_frontal', t('الأمامي المرسوم', 'Traced Frontal'), { x: 4.67, y: 0.94, w: 3.98, h: 2.38 });
      await addTracedPhotoBox(slideOcc, 'intraoral_left', 'intraoral_left', t('الجانب الأيسر المرسوم', 'Traced Left Buccal'), { x: 8.89, y: 0.94, w: 3.98, h: 2.38 });

      const ioFrontAna = getLatestAnalysis('photo_analysis', 'intraoral_frontal');
      const ioRightAna = getLatestAnalysis('photo_analysis', 'intraoral_right');
      const ioLeftAna = getLatestAnalysis('photo_analysis', 'intraoral_left');
      const extraPhotoMetrics = [
        ...(ioFrontAna?.metrics ?? []),
        ...(ioRightAna?.metrics ?? []),
        ...(ioLeftAna?.metrics ?? []),
      ].filter((m) => m.value !== null);

      const occRows: PptxGenJS.TableRow[] = [
        [
          tc(t('العلاقة الإطباقية', 'Occlusal Relationship'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('اليمين / العلوي', 'Right / Maxillary'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('اليسار / السفلي', 'Left / Mandibular'), { bold: true, fill: { color: C.navy }, color: C.white }),
        ],
        trRow(t('علاقة الأرحاء الأولى (Molar Rel.)', 'First Molar Relationship'), formatExamField(io.molarRelRight, isAr), formatExamField(io.molarRelLeft, isAr)),
        trRow(t('علاقة الأنياب (Canine Rel.)', 'Canine Relationship'), formatExamField(io.canineRelRight, isAr), formatExamField(io.canineRelLeft, isAr)),
        trRow(t('البروز الأفقي والعمودي (OJ / OB)', 'Overjet / Overbite'), formatExamField(io.overjetMm, isAr), `${formatExamField(io.overbiteMm, isAr)} · ${formatExamField(io.deepBite, isAr)}`),
        trRow(t('الخطوط المتوسطة والعضة المعكوسة', 'Midlines & Crossbite'), `${formatExamField(io.midlineUpper, isAr)} / ${formatExamField(io.midlineLower, isAr)}`, `${formatExamField(io.crossbite, isAr)} · ${formatExamField(io.openBite, isAr)}`),
      ];

      for (const pm of extraPhotoMetrics.slice(0, 4)) {
        occRows.push(
          trRow(
            isAr ? pm.labelAr : pm.labelEn,
            `${pm.value} ${pm.unit}`,
            `${pm.normRange} · ${pm.interpretation}`,
          ),
        );
      }

      slideOcc.addTable(occRows, {
        x: 0.45,
        y: 3.46,
        w: 12.43,
        colW: [3.63, 4.4, 4.4],
        fontSize: 9.4,
        fontFace: FONT,
        color: C.slate900,
        fill: { color: C.white },
        border: { pt: 0.5, color: C.slate200 },
        valign: 'middle',
      });
    }

    // ── 7. PANORAMIC X-RAY (OPG) & PALMER QUADRANT DENTAL FORMULA (PDF Slide 12) ──
    if (cfg.id === 'opg') {
      const slide = pptx.addSlide();
      addHeaderFooter(
        slide,
        t('أشعة البانوراما (OPG) والمخطط السني الرباعي (Palmer / FDI)', 'Panoramic X-Ray (OPG) & Dental Formula (Palmer Quadrant Cross)'),
        t('الفحوصات الشعاعية · OPG والمخطط السني', 'RADIOGRAPHS · PANORAMIC & DENTAL FORMULA'),
      );

      const opgMedia = findMedia('panoramic_opg');
      await addPhotoBox(
        slide,
        opgMedia,
        opgMedia ? `${opgMedia.title} (${opgMedia.stage} · ${opgMedia.captureDate})` : t('أشعة البانوراما (OPG)', 'Panoramic Radiograph (OPG)'),
        { x: 0.45, y: 0.96, w: 6.75, h: 4.55 },
        true,
      );

      // Right Panel: Palmer / Zsigmondy Cross (8 7 6 5 4 3 2 1 | 1 2 3 4 5 6 7 8) matching PDF Slide 12!
      slide.addShape(pptx.ShapeType.rect, {
        x: 7.4,
        y: 0.96,
        w: 5.48,
        h: 4.55,
        fill: { color: C.white },
        line: { color: C.slate200, width: 1 },
      });
      slide.addText(t('الصيغة السنية الرباعية (الأحمر = مفقود/مخلوع، البرتقالي = مخطط للخلع)', 'Dental Quadrant Formula (Red = Missing/Extracted, Orange = Planned Ext.)'), {
        x: 7.52,
        y: 1.06,
        w: 5.24,
        h: 0.34,
        fontSize: 9.8,
        bold: true,
        color: C.navy,
        fontFace: FONT,
        align: 'center',
      });

      const fdiChart = patient.clinicalExam.fdiChart || {};
      const urFdi = ['18', '17', '16', '15', '14', '13', '12', '11'];
      const ulFdi = ['21', '22', '23', '24', '25', '26', '27', '28'];
      const lrFdi = ['48', '47', '46', '45', '44', '43', '42', '41'];
      const llFdi = ['31', '32', '33', '34', '35', '36', '37', '38'];

      const makePalmerCell = (fdi: string): PptxGenJS.TableCell => {
        const palmerDigit = fdi.slice(1);
        const st: ToothStatus = fdiChart[fdi]?.status || 'present';
        const sty = TOOTH_STATUS_STYLE[st] || TOOTH_STATUS_STYLE.present;
        return tc(`${palmerDigit}\n(${fdi})`, {
          bold: st !== 'present',
          fontSize: 8.2,
          align: 'center',
          valign: 'middle',
          fill: { color: sty.fill },
          color: sty.text,
        });
      };

      const palmerUpperRow: PptxGenJS.TableRow = [
        ...urFdi.map(makePalmerCell),
        tc('│', { bold: true, align: 'center', fill: { color: C.navy }, color: C.orange, fontSize: 10 }),
        ...ulFdi.map(makePalmerCell),
      ];
      const palmerLowerRow: PptxGenJS.TableRow = [
        ...lrFdi.map(makePalmerCell),
        tc('│', { bold: true, align: 'center', fill: { color: C.navy }, color: C.orange, fontSize: 10 }),
        ...llFdi.map(makePalmerCell),
      ];

      slide.addTable([palmerUpperRow, palmerLowerRow], {
        x: 7.52,
        y: 1.48,
        w: 5.24,
        colW: [...Array(8).fill(0.305), 0.36, ...Array(8).fill(0.305)],
        rowH: [0.48, 0.48],
        border: { pt: 0.75, color: C.navy },
      });

      const allEntries = Object.values(fdiChart);
      const groupBy = (st: ToothStatus) => allEntries.filter((x) => x.status === st).map((x) => `#${x.fdi}`);
      const notableLines = [
        groupBy('missing').length > 0 && `• ${t('مفقودة / مخلوعة (Missing):', 'Missing / Extracted:')} ${groupBy('missing').join(', ')}`,
        groupBy('extract_planned').length > 0 && `• ${t('مخططة للخلع (Planned Ext.):', 'Planned Extraction:')} ${groupBy('extract_planned').join(', ')}`,
        groupBy('impacted').length > 0 && `• ${t('منطمرة (Impacted):', 'Impacted Teeth:')} ${groupBy('impacted').join(', ')}`,
        groupBy('unerupted').length > 0 && `• ${t('غير بازغة (Unerupted):', 'Unerupted Teeth:')} ${groupBy('unerupted').join(', ')}`,
        groupBy('caries').length > 0 && `• ${t('تسوس / نخور (Caries):', 'Carious Teeth:')} ${groupBy('caries').join(', ')}`,
        groupBy('restored').length > 0 && `• ${t('مرممة (Restored):', 'Restored Teeth:')} ${groupBy('restored').join(', ')}`,
      ].filter(Boolean) as string[];

      const toothNotes = allEntries
        .filter((x) => x.note?.trim())
        .slice(0, 5)
        .map((x) => `#${x.fdi}: ${x.note.trim()}`);

      slide.addText(
        [
          notableLines.length > 0
            ? notableLines.join('\n')
            : t('• صيغة سنية مكتملة دون فقد أو انطمار مسجل.', '• Complete dentition recorded without missing or impacted teeth.'),
          toothNotes.length > 0 ? `\n${t('ملاحظات الأسنان التفصيلية:', 'Tooth-Specific Notes:')}\n${toothNotes.join('  |  ')}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        {
          x: 7.56,
          y: 2.6,
          w: 5.16,
          h: 2.78,
          fontSize: 9.4,
          color: C.slate800,
          fontFace: FONT,
          valign: 'top',
          align: isAr ? 'right' : 'left',
        },
      );

      // Radiographic OPG Evaluation Box
      const opgFindingsText =
        !excludeInternalNotes && opgMedia?.notes?.trim()
          ? opgMedia.notes
          : t(
              'تقييم أشعة البانوراما: تقييم مستوى العظم السنخي، توازي وطول الجذور، الجيوب الفكية، اللقمتين الفكيتين، ووضعية الأرحاء الثالثة.',
              'Panoramic Evaluation: Alveolar crest height, root morphology & parallelism, maxillary sinuses, condylar symmetry, and third molar status.',
            );

      slide.addShape(pptx.ShapeType.rect, {
        x: 0.45,
        y: 5.66,
        w: 12.43,
        h: 1.32,
        fill: { color: C.white },
        line: { color: C.teal, width: 1 },
      });
      slide.addText(`${t('التقييم الشعاعي للبانوراما (Radiographic Findings):', 'Panoramic Radiographic Evaluation:')}\n${opgFindingsText}`, {
        x: 0.65,
        y: 5.76,
        w: 12.0,
        h: 1.12,
        fontSize: 10.2,
        color: C.slate900,
        fontFace: FONT,
        valign: 'top',
        align: isAr ? 'right' : 'left',
      });
    }

    // ── 8. LATERAL CEPHALOGRAM + TRACED CEPHALOMETRIC OVERLAY (PDF Slide 13 + Traced Ceph!) ──
    if (cfg.id === 'ceph_xray') {
      const cephAna = getLatestAnalysis('cephalometric');
      const cephMedia = findMedia('lateral_ceph', ['T0', 'T1', 'T2', 'T3'], cephAna?.linkedMediaId);

      // Slide 8A: Clean Lateral Cephalometric X-Ray (matching PDF Slide 13)
      const slideRaw = pptx.addSlide();
      addHeaderFooter(
        slideRaw,
        t('أشعة السيفالومتري الجانبية (Lateral Cephalometric X-Ray)', 'Lateral Cephalometric X-Ray'),
        t('الفحوصات الشعاعية · السيفالومتري', 'RADIOGRAPHS · LATERAL CEPHALOGRAM'),
      );

      await addPhotoBox(
        slideRaw,
        cephMedia,
        cephMedia
          ? `${cephMedia.title} (${cephMedia.stage} · ${cephMedia.captureDate})`
          : t('أشعة السيفالومتري الجانبية', 'Lateral Cephalometric Radiograph'),
        { x: 0.45, y: 0.96, w: 8.5, h: 5.98 },
        true,
      );

      slideRaw.addShape(pptx.ShapeType.rect, {
        x: 9.15,
        y: 0.96,
        w: 3.73,
        h: 5.98,
        fill: { color: C.white },
        line: { color: C.slate200, width: 1 },
      });
      slideRaw.addText(t('بيانات السجل والمعايرة', 'Radiographic Record & Calibration'), {
        x: 9.32,
        y: 1.12,
        w: 3.4,
        h: 0.38,
        fontSize: 11.8,
        bold: true,
        color: C.navy,
        fontFace: FONT,
        align: isAr ? 'right' : 'left',
      });

      const rawDetails = [
        `${t('المرحلة:', 'Stage:')} ${cephMedia?.stage || 'T0'}`,
        `${t('تاريخ التصوير:', 'Capture Date:')} ${cephMedia?.captureDate || '—'}`,
        `${t('المصدر / الجهاز:', 'Imaging Unit:')} ${cephMedia?.source || '—'}`,
        `${t('المعايرة الخطية:', 'Calibration:')} ${cephMedia?.calibration.isCalibrated ? `${cephMedia.calibration.pixelsPerMm} px/mm` : t('غير معايرة', 'Uncalibrated')}`,
        `${t('عدد المعالم المرسومة:', 'Placed Landmarks:')} ${Object.keys(cephAna?.landmarks || {}).length}`,
        !excludeInternalNotes && cephMedia?.notes ? `\n${t('ملاحظات الأشعة:', 'Radiograph Notes:')}\n${cephMedia.notes}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      slideRaw.addText(rawDetails, {
        x: 9.32,
        y: 1.62,
        w: 3.4,
        h: 5.1,
        fontSize: 10.2,
        color: C.slate800,
        fontFace: FONT,
        valign: 'top',
        align: isAr ? 'right' : 'left',
      });

      // Slide 8B: Full Traced Cephalometric Radiograph with Landmarks, Planes & Tooth Silhouettes!
      const slideTraced = pptx.addSlide();
      addHeaderFooter(
        slideTraced,
        t('الرسم والتتبع السيفالومتري التشريحي (Cephalometric Tracing)', 'Cephalometric Anatomical Tracing & Planes Overlay'),
        t('تحليل السيفالومتري · الصورة المرسومة', 'CEPHALOMETRIC TRACING OVERLAY'),
      );

      const tracedB64 = anonymize ? null : await renderCephalometricTracingImage(cephMedia, cephAna, imgCache, isAr);
      addDataUrlBox(
        slideTraced,
        tracedB64,
        t(
          'التتبع السيفالومتري المرسوم (S-N · FH · ANS-PNS · Go-Me · U1/L1 · E-Line · البروفايل الرخو)',
          'Rendered Cephalometric Tracing (S-N · FH · Palatal · Go-Me · U1/L1 Silhouettes · E-Line · Soft Profile)',
        ),
        { x: 0.45, y: 0.96, w: 7.45, h: 5.98 },
        true,
      );

      // Right Key Summary & Color Legend Card
      const getCephStr = (key: string) => {
        const m = cephAna?.metrics.find((x) => x.key === key);
        return m && m.value !== null ? `${m.value}${m.unit === 'deg' ? '°' : ' mm'} (${m.interpretation})` : '—';
      };

      const keySummaryRows: PptxGenJS.TableRow[] = [
        [
          tc(t('الزاوية / المستوى', 'Key Ceph Metric'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('القيمة والتفسير', 'Value & Reading'), { bold: true, fill: { color: C.navy }, color: C.white }),
        ],
        trRow('SNA', getCephStr('SNA')),
        trRow('SNB', getCephStr('SNB')),
        trRow('ANB', getCephStr('ANB')),
        trRow('Wits (AO–BO)', getCephStr('WITS_MM')),
        trRow('FMA / SN-GoGn', `${getCephStr('FMA').split(' ')[0]} / ${getCephStr('SN_GOGN').split(' ')[0]}`),
        trRow('U1–SN / U1–NA', `${getCephStr('U1_SN').split(' ')[0]} / ${getCephStr('U1_NA_DEG').split(' ')[0]}`),
        trRow('IMPA / L1–NB', `${getCephStr('IMPA').split(' ')[0]} / ${getCephStr('L1_NB_DEG').split(' ')[0]}`),
        trRow('Interincisal', getCephStr('INTERINCISAL')),
        trRow('Upper / Lower E-Line', `${getCephStr('LS_ELINE').split(' ')[0]} / ${getCephStr('LI_ELINE').split(' ')[0]}`),
      ];

      slideTraced.addTable(keySummaryRows, {
        x: 8.1,
        y: 0.96,
        w: 4.78,
        colW: [1.68, 3.1],
        fontSize: 9.3,
        fontFace: FONT,
        color: C.slate900,
        fill: { color: C.white },
        border: { pt: 0.5, color: C.slate200 },
        valign: 'middle',
      });

      slideTraced.addShape(pptx.ShapeType.rect, {
        x: 8.1,
        y: 5.58,
        w: 4.78,
        h: 1.36,
        fill: { color: C.navyDark },
        line: { color: C.orange, width: 1 },
      });
      slideTraced.addText(
        t(
          'دليل ألوان المستويات المرسومة:\n• الأزرق السماوي: قاعدة الجمجمة (S–N)   • البنفسجي: فرانكفورت (Po–Or)\n• التركواز: المستوى الحنكي (ANS–PNS)   • الوردي: المستوى الفكي (Go–Me)\n• الأصفر: الإطباق والبروفايل   • الأخضر المتقطع: خط التجميل Ricketts E',
          'Tracing Planes Color Legend:\n• Sky Blue: Cranial Base (S–N)   • Violet: Frankfort (Po–Or)\n• Teal: Palatal (ANS–PNS)   • Pink: Mandibular (Go–Me)\n• Coral/Blue Teeth: U1 & L1   • Green Dashed: Ricketts E-Line',
        ),
        {
          x: 8.24,
          y: 5.66,
          w: 4.5,
          h: 1.2,
          fontSize: 8.6,
          color: C.white,
          fontFace: FONT,
          valign: 'middle',
          align: isAr ? 'right' : 'left',
        },
      );
    }

    // ── 9. CEPHALOMETRIC ANALYSIS TABLE (GROUPED BY AREA OF STUDY — PDF Slide 14) ──
    if (cfg.id === 'ceph_analysis') {
      const cephAnalyses = patient.analyses.filter((a) => a.analysisType === 'cephalometric');
      const cephT0 = cephAnalyses.find((a) => a.stage === 'T0') || cephAnalyses[0];
      const cephProgress = cephAnalyses.find((a) => a.id !== cephT0?.id);
      const allGroupedRows: PptxGenJS.TableRow[] = [];

      if (cephT0 && cephT0.metrics.length > 0) {
        const usedKeys = new Set<string>();
        for (const grp of CEPH_DOMAIN_GROUPS) {
          const grpMetrics = reportableCephMetrics(cephT0.metrics).filter((m) => grp.keys.includes(m.key));
          for (const m of grpMetrics) {
            usedKeys.add(m.key);
            const dev = isMetricOutOfNorm(m.value, m.normRange);
            const valBg = dev === 'high' ? C.roseBg : dev === 'low' ? C.amberBg : C.white;
            const valColor = dev === 'high' ? C.rose : dev === 'low' ? C.amber : C.slate900;
            const progMetric = cephProgress?.metrics.find((pm) => pm.key === m.key);
            const rowCells: PptxGenJS.TableCell[] = [
              tc(isAr ? grp.labelAr : grp.labelEn, { bold: true, color: C.navy, fill: { color: C.slate100 } }),
              tc(isAr ? m.labelAr : m.labelEn),
              tc(m.normRange || '—', { align: 'center', color: C.slate600 }),
              tc(m.value !== null ? `${m.value} ${m.unit}` : '—', {
                bold: true,
                align: 'center',
                fill: { color: valBg },
                color: valColor,
              }),
            ];
            if (cephProgress) {
              rowCells.push(
                tc(progMetric && progMetric.value !== null ? `${progMetric.value} ${progMetric.unit}` : '—', {
                  bold: true,
                  align: 'center',
                  color: C.teal,
                }),
              );
            }
            rowCells.push(tc(m.interpretation || '—', { color: valColor }));
            allGroupedRows.push(rowCells);
          }
        }
        for (const m of reportableCephMetrics(cephT0.metrics).filter((x) => !usedKeys.has(x.key))) {
          const dev = isMetricOutOfNorm(m.value, m.normRange);
          const valBg = dev === 'high' ? C.roseBg : dev === 'low' ? C.amberBg : C.white;
          const valColor = dev === 'high' ? C.rose : dev === 'low' ? C.amber : C.slate900;
          const progMetric = cephProgress?.metrics.find((pm) => pm.key === m.key);
          const rowCells: PptxGenJS.TableCell[] = [
            tc(t('قياسات إضافية', 'Additional'), { bold: true, fill: { color: C.slate100 } }),
            tc(isAr ? m.labelAr : m.labelEn),
            tc(m.normRange || '—', { align: 'center', color: C.slate600 }),
            tc(m.value !== null ? `${m.value} ${m.unit}` : '—', {
              bold: true,
              align: 'center',
              fill: { color: valBg },
              color: valColor,
            }),
          ];
          if (cephProgress) {
            rowCells.push(
              tc(progMetric && progMetric.value !== null ? `${progMetric.value} ${progMetric.unit}` : '—', {
                bold: true,
                align: 'center',
                color: C.teal,
              }),
            );
          }
          rowCells.push(tc(m.interpretation || '—', { color: valColor }));
          allGroupedRows.push(rowCells);
        }
      }

      const pages = paginateRows(allGroupedRows, 13);
      if (pages.length === 0) {
        const slide = pptx.addSlide();
        addHeaderFooter(
          slide,
          t('جدول التحليل السيفالومتري المصنّف (Cephalometric Analysis)', 'Cephalometric Analysis (Grouped by Area of Study)'),
          t('تحاليل السيفالومتري', 'CEPHALOMETRIC ANALYSIS'),
        );
        slide.addText(t('لا يوجد تحليل سيفالومتري محفوظ لهذه الحالة بعد.', 'No cephalometric analysis saved for this case yet.'), {
          x: 0.6,
          y: 3.0,
          w: 12.1,
          h: 0.8,
          fontSize: 14,
          color: C.slate600,
          align: 'center',
          fontFace: FONT,
        });
      } else {
        pages.forEach((chunk, pIdx) => {
          const slide = pptx.addSlide();
          addHeaderFooter(
            slide,
            `${t('التحليل السيفالومتري الشامل حسب مجال الدراسة', 'Cephalometric Analysis (Area of Study)')}${pages.length > 1 ? ` (${pIdx + 1}/${pages.length})` : ''}`,
            `${cephT0?.templateName || 'Steiner / Tweed / Ricketts / McNamara / Jarabak'}`,
          );

          const headerRow: PptxGenJS.TableRow = [
            tc(t('مجال الدراسة (Area of Study)', 'Area of Study'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('القياس (Measurement)', 'Measurement'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('المعيار (Standard)', 'Standard'), { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
            tc(`${t('القيمة', 'Initial')} (${cephT0?.stage || 'T0'})`, { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
            ...(cephProgress
              ? [tc(`${cephProgress.stage}`, { bold: true, align: 'center', fill: { color: C.teal }, color: C.white })]
              : []),
            tc(t('التفسير السريري (Interpretation)', 'Clinical Interpretation'), { bold: true, fill: { color: C.navy }, color: C.white }),
          ];

          slide.addTable([headerRow, ...chunk], {
            x: 0.45,
            y: 0.94,
            w: 12.43,
            colW: cephProgress ? [2.25, 2.85, 1.45, 1.2, 1.15, 3.53] : [2.45, 3.15, 1.55, 1.35, 3.93],
            fontSize: 9.2,
            fontFace: FONT,
            color: C.slate900,
            fill: { color: C.white },
            border: { pt: 0.5, color: C.slate200 },
            valign: 'middle',
          });
        });
      }
    }

    // ── 10. COMPLETE DENTAL, CAST, BOLTON, PERMANENT, MIXED & 3D ANALYSES (PDF Slides 15–16+) ──
    if (cfg.id === 'cast_bolton') {
      const castAna = getLatestAnalysis('cast_bolton');
      const mixedAna = getLatestAnalysis('mixed_dentition');
      const meshAna = getLatestAnalysis('model3d_mesh');
      const cbctAna = getLatestAnalysis('cbct_3d');
      const io = patient.clinicalExam.intraoral;

      // ── Slide 10A: Cast Occlusal Relationship (Right | Parameter | Left — matching PDF Slide 15) ──
      const slideCastRel = pptx.addSlide();
      addHeaderFooter(
        slideCastRel,
        t('تحليل النماذج الجبسية والعلاقات الإطباقية (Cast Occlusal Analysis)', 'Cast Analysis — Bilateral Occlusal Relationships'),
        t('قياسات الأسنان والنماذج · العلاقات الإطباقية', 'CAST MODEL ANALYSIS · OCCLUSAL'),
      );

      await addPhotoBox(slideCastRel, findMedia('intraoral_upper'), t('النموذج / القوس العلوي', 'Maxillary Cast / Arch'), { x: 0.45, y: 0.96, w: 3.9, h: 2.92 });
      await addPhotoBox(slideCastRel, findMedia('intraoral_lower'), t('النموذج / القوس السفلي', 'Mandibular Cast / Arch'), { x: 0.45, y: 4.02, w: 3.9, h: 2.92 });

      const speeMetric = castAna?.metrics.find((m) => m.key === 'CAST_SPEE');
      const ojMetric = castAna?.metrics.find((m) => m.key === 'CAST_OJ');
      const obMetric = castAna?.metrics.find((m) => m.key === 'CAST_OB');

      // Bilateral Right | Parameter | Left Table (matching Page 15 of PDF!)
      const bilateralRows: PptxGenJS.TableRow[] = [
        [
          tc(t('اليمين / العلوي (Right / Upper)', 'Right / Upper'), { bold: true, align: 'center', fill: { color: C.teal }, color: C.white }),
          tc(t('المعيار الإطباقي (Parameter)', 'Cast Occlusal Parameter'), { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
          tc(t('اليسار / السفلي (Left / Lower)', 'Left / Lower'), { bold: true, align: 'center', fill: { color: C.teal }, color: C.white }),
        ],
        [
          tc(obMetric?.value !== null && obMetric ? `${obMetric.value} mm` : formatExamField(io.overbiteMm, isAr), { align: 'center' }),
          tc(t('العضة العميقة / التغطية العمودية (Deep Bite / OB)', 'Deep Bite / Overbite'), { bold: true, align: 'center', fill: { color: C.slate100 } }),
          tc(formatExamField(io.deepBite, isAr), { align: 'center' }),
        ],
        [
          tc(formatExamField(io.canineRelRight, isAr), { align: 'center', bold: true }),
          tc(t('علاقة الأنياب (Canine Relationship)', 'Canine Relationship'), { bold: true, align: 'center', fill: { color: C.slate100 } }),
          tc(formatExamField(io.canineRelLeft, isAr), { align: 'center', bold: true }),
        ],
        [
          tc(formatExamField(io.molarRelRight, isAr), { align: 'center', bold: true }),
          tc(t('علاقة الأرحاء الأولى (Molar Relationship)', 'Molar Relationship'), { bold: true, align: 'center', fill: { color: C.slate100 } }),
          tc(formatExamField(io.molarRelLeft, isAr), { align: 'center', bold: true }),
        ],
        [
          tc(speeMetric?.value !== null && speeMetric ? `${speeMetric.value} mm` : formatExamField(io.deepBite, isAr), { align: 'center' }),
          tc(t('قوس سبي (Curve of Spee)', 'Curve of Spee'), { bold: true, align: 'center', fill: { color: C.slate100 } }),
          tc(speeMetric?.interpretation || (speeMetric?.value ? `${speeMetric.value} mm` : '—'), { align: 'center' }),
        ],
        [
          tc(formatExamField(io.crossbite, isAr), { align: 'center' }),
          tc(t('العضة المعكوسة الخلفية / الأمامية (Crossbite)', 'Posterior / Anterior Crossbite'), { bold: true, align: 'center', fill: { color: C.slate100 } }),
          tc(formatExamField(io.openBite, isAr), { align: 'center' }),
        ],
        [
          tc(ojMetric?.value !== null && ojMetric ? `${ojMetric.value} mm` : formatExamField(io.overjetMm, isAr), { align: 'center', bold: true }),
          tc(t('البروز الأفقي (Overjet)', 'Overjet'), { bold: true, align: 'center', fill: { color: C.slate100 } }),
          tc('Norm: 2 – 3 mm', { align: 'center', color: C.slate600 }),
        ],
        [
          tc(formatExamField(io.crowdingUpper, isAr), { align: 'center' }),
          tc(t('ازدحام / فراغات القوس (Crowding / Spacing)', 'Arch Crowding / Spacing'), { bold: true, align: 'center', fill: { color: C.slate100 } }),
          tc(formatExamField(io.crowdingLower, isAr), { align: 'center' }),
        ],
      ];

      slideCastRel.addTable(bilateralRows, {
        x: 4.55,
        y: 0.96,
        w: 8.33,
        colW: [2.75, 2.83, 2.75],
        fontSize: 9.8,
        fontFace: FONT,
        color: C.slate900,
        fill: { color: C.white },
        border: { pt: 0.5, color: C.slate200 },
        valign: 'middle',
      });

      // ── Slide 10B: Bolton's Tooth-Size Discrepancy Analysis (matching PDF Slide 16!) ──
      if (castAna?.toothWidths && Object.keys(castAna.toothWidths).length > 0) {
        const slideBolton = pptx.addSlide();
        addHeaderFooter(
          slideBolton,
          t("تحليل بولتون لتناسب أحجام الأسنان (Bolton's Analysis)", "Bolton's Tooth-Size Discrepancy Analysis"),
          t('تحاليل الأسنان الدائمة · بولتون', 'CAST ANALYSIS · BOLTON'),
        );

        const tw = castAna.toothWidths;
        const bolton = computeBoltonAndSpace(
          tw,
          castAna.spaceAvailableUpper ?? null,
          castAna.spaceAvailableLower ?? null,
        );

        const upper12 = ['16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26'];
        const lower12 = ['46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36'];

        const twTable: PptxGenJS.TableRow[] = [
          [
            tc(t('السن العلوي', 'Maxillary 12'), { bold: true, fill: { color: C.navy }, color: C.white }),
            ...upper12.map((f) =>
              tc(`#${f}`, {
                bold: true,
                align: 'center',
                fill: { color: ['13', '12', '11', '21', '22', '23'].includes(f) ? C.teal : C.navy },
                color: C.white,
              }),
            ),
            tc(t('المجموع', 'Sum'), { bold: true, align: 'center', fill: { color: C.orange }, color: C.navy }),
          ],
          [
            tc(t('العرض (مم)', 'Width (mm)'), { bold: true, fill: { color: C.slate100 } }),
            ...upper12.map((f) => tc(tw[f] ? String(tw[f]) : '—', { align: 'center', bold: ['13', '12', '11', '21', '22', '23'].includes(f) })),
            tc(`${bolton.u12 ?? '—'}`, { bold: true, align: 'center', fill: { color: C.orangeBg }, color: C.navy }),
          ],
          [
            tc(t('السن السفلي', 'Mandibular 12'), { bold: true, fill: { color: C.navy }, color: C.white }),
            ...lower12.map((f) =>
              tc(`#${f}`, {
                bold: true,
                align: 'center',
                fill: { color: ['43', '42', '41', '31', '32', '33'].includes(f) ? C.teal : C.navy },
                color: C.white,
              }),
            ),
            tc(t('المجموع', 'Sum'), { bold: true, align: 'center', fill: { color: C.orange }, color: C.navy }),
          ],
          [
            tc(t('العرض (مم)', 'Width (mm)'), { bold: true, fill: { color: C.slate100 } }),
            ...lower12.map((f) => tc(tw[f] ? String(tw[f]) : '—', { align: 'center', bold: ['43', '42', '41', '31', '32', '33'].includes(f) })),
            tc(`${bolton.l12 ?? '—'}`, { bold: true, align: 'center', fill: { color: C.orangeBg }, color: C.navy }),
          ],
        ];

        slideBolton.addTable(twTable, {
          x: 0.45,
          y: 0.95,
          w: 12.43,
          colW: [1.55, ...Array(12).fill(9.98 / 12), 0.9],
          fontSize: 9.2,
          fontFace: FONT,
          color: C.slate900,
          fill: { color: C.white },
          border: { pt: 0.5, color: C.slate200 },
        });

        const idealL6 = bolton.u6 !== null ? Number(((bolton.u6 * 77.2) / 100).toFixed(2)) : null;
        const idealU6 = bolton.l6 !== null ? Number(((bolton.l6 * 100) / 77.2).toFixed(2)) : null;
        const antStepEquation =
          bolton.anteriorRatio !== null && bolton.u6 !== null && bolton.l6 !== null && bolton.anteriorExcess !== null
            ? bolton.anteriorRatio > 77.2
              ? `${t('المثالي للسفلي 6', 'Ideal Mand. 6')} = (${bolton.u6} × 77.2) / 100 = ${idealL6} mm\n${t('الزيادة الأمامية السفلية (Mandibular Anterior Excess)', 'Mandibular Anterior Excess')} = ${bolton.l6} − ${idealL6} = +${bolton.anteriorExcess} mm`
              : `${t('المثالي للعلوي 6', 'Ideal Max. 6')} = (${bolton.l6} × 100) / 77.2 = ${idealU6} mm\n${t('الزيادة الأمامية العلوية (Maxillary Anterior Excess)', 'Maxillary Anterior Excess')} = ${bolton.u6} − ${idealU6} = +${bolton.anteriorExcess} mm`
            : t('بيانات ناقصة — لا يمكن حساب الزيادة الأمامية', 'Incomplete tooth widths — anterior excess unavailable');

        const idealL12 = bolton.u12 !== null ? Number(((bolton.u12 * 91.3) / 100).toFixed(2)) : null;
        const idealU12 = bolton.l12 !== null ? Number(((bolton.l12 * 100) / 91.3).toFixed(2)) : null;
        const ovStepEquation =
          bolton.overallRatio !== null && bolton.u12 !== null && bolton.l12 !== null && bolton.overallExcess !== null
            ? bolton.overallRatio > 91.3
              ? `${t('المثالي للسفلي 12', 'Ideal Mand. 12')} = (${bolton.u12} × 91.3) / 100 = ${idealL12} mm\n${t('الزيادة الكلية السفلية (Mandibular Overall Excess)', 'Mandibular Overall Excess')} = ${bolton.l12} − ${idealL12} = +${bolton.overallExcess} mm`
              : `${t('المثالي للعلوي 12', 'Ideal Max. 12')} = (${bolton.l12} × 100) / 91.3 = ${idealU12} mm\n${t('الزيادة الكلية العلوية (Maxillary Overall Excess)', 'Maxillary Overall Excess')} = ${bolton.u12} − ${idealU12} = +${bolton.overallExcess} mm`
            : t('بيانات ناقصة — لا يمكن حساب الزيادة الكلية', 'Incomplete tooth widths — overall excess unavailable');

        slideBolton.addShape(pptx.ShapeType.rect, {
          x: 0.45,
          y: 3.05,
          w: 6.05,
          h: 3.9,
          fill: { color: C.white },
          line: { color: C.navy, width: 1.4 },
        });
        slideBolton.addText(
          `${t('نسبة بولتون الأمامية (Anterior Ratio — 6 Teeth)', 'Anterior Bolton Analysis (Canine to Canine)')}\n\n` +
            `• Maxillary 6 (13–23): ${['13', '12', '11', '21', '22', '23'].map((k) => tw[k] ?? '—').join(' + ')} = ${bolton.u6 ?? '—'} mm\n` +
            `• Mandibular 6 (43–33): ${['43', '42', '41', '31', '32', '33'].map((k) => tw[k] ?? '—').join(' + ')} = ${bolton.l6 ?? '—'} mm\n` +
            `• Anterior Ratio = (${bolton.l6 ?? '—'} / ${bolton.u6 ?? '—'}) × 100 = ${bolton.anteriorRatio ?? '—'}%  (Norm: 77.2% ± 1.65%)\n\n` +
            `${antStepEquation}`,
          {
            x: 0.65,
            y: 3.2,
            w: 5.65,
            h: 3.55,
            fontSize: 10.2,
            color: C.slate900,
            fontFace: FONT,
            valign: 'top',
            align: isAr ? 'right' : 'left',
          },
        );

        slideBolton.addShape(pptx.ShapeType.rect, {
          x: 6.83,
          y: 3.05,
          w: 6.05,
          h: 3.9,
          fill: { color: C.white },
          line: { color: C.teal, width: 1.4 },
        });
        slideBolton.addText(
          `${t('نسبة بولتون الكلية (Overall Ratio — 12 Teeth) والمسافة', 'Overall Bolton Analysis (12 Teeth) & Arch Space')}\n\n` +
            `• Sum Maxillary 12 (16–26) = ${bolton.u12 ?? '—'} mm   |   Sum Mandibular 12 (46–36) = ${bolton.l12 ?? '—'} mm\n` +
            `• Overall Ratio = (${bolton.l12 ?? '—'} / ${bolton.u12 ?? '—'}) × 100 = ${bolton.overallRatio ?? '—'}%  (Norm: 91.3% ± 1.91%)\n` +
            `${ovStepEquation}\n\n` +
            `• ${t('فارق المسافة العلوي (Arch Perimeter 5–5):', 'Upper Arch Discrepancy (5–5):')} ${castAna.spaceAvailableUpper ?? '—'} − ${bolton.u10 ?? '—'} = ${bolton.upperDiscrepancy ?? '—'} mm\n` +
            `• ${t('فارق المسافة السفلي (Carey 5–5):', 'Lower Carey Discrepancy (5–5):')} ${castAna.spaceAvailableLower ?? '—'} − ${bolton.l10 ?? '—'} = ${bolton.lowerDiscrepancy ?? '—'} mm`,
          {
            x: 7.03,
            y: 3.2,
            w: 5.65,
            h: 3.55,
            fontSize: 10.0,
            color: C.slate900,
            fontFace: FONT,
            valign: 'top',
            align: isAr ? 'right' : 'left',
          },
        );
      }

      // ── Slide 10C: Complete Permanent Dentition Cast Analyses (Pont, Linder-Harth, Korkhaus, Ashley-Howe, Little, Peck, Carey) ──
      if (castAna && castAna.metrics.length > 0) {
        const permRows: PptxGenJS.TableRow[] = castAna.metrics.map((m) => {
          const dev = isMetricOutOfNorm(m.value, m.normRange);
          const col = dev === 'high' ? C.rose : dev === 'low' ? C.amber : C.slate900;
          const bg = dev === 'high' ? C.roseBg : dev === 'low' ? C.amberBg : C.white;
          return [
            tc(isAr ? m.labelAr : m.labelEn, { bold: true, color: C.navy }),
            tc(m.formulaDesc || '—', { color: C.slate600 }),
            tc(m.normRange || '—', { align: 'center', color: C.slate600 }),
            tc(m.value !== null ? `${m.value} ${m.unit}` : '—', { bold: true, align: 'center', fill: { color: bg }, color: col }),
            tc(m.interpretation || '—', { color: col }),
          ];
        });

        const permChunks = paginateRows(permRows, 12);
        permChunks.forEach((chunk, cIdx) => {
          const sPerm = pptx.addSlide();
          addHeaderFooter(
            sPerm,
            `${t('تحاليل الأسنان الدائمة والنماذج التفصيلية (Permanent Cast Suite)', 'Comprehensive Permanent Dentition Model Analyses')}${permChunks.length > 1 ? ` (${cIdx + 1}/${permChunks.length})` : ''}`,
            'Bolton · Carey · Pont · Linder-Harth · Korkhaus · Ashley-Howe · Little · Peck & Peck',
          );
          const head: PptxGenJS.TableRow = [
            tc(t('التحليل / المؤشر', 'Model Analysis / Index'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('المعادلة / الأساس العلمي', 'Formula / Reference'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('المعيار', 'Standard'), { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
            tc(t('القيمة', 'Measured'), { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
            tc(t('التفسير والخطة السريرية', 'Clinical Interpretation'), { bold: true, fill: { color: C.navy }, color: C.white }),
          ];
          sPerm.addTable([head, ...chunk], {
            x: 0.45,
            y: 0.95,
            w: 12.43,
            colW: [3.05, 2.75, 1.55, 1.35, 3.73],
            fontSize: 9.1,
            fontFace: FONT,
            color: C.slate900,
            fill: { color: C.white },
            border: { pt: 0.5, color: C.slate200 },
            valign: 'middle',
          });
        });
      }

      // ── Slide 10D: Complete Mixed Dentition Analyses Suite (Space Available, Moyers, Tanaka-Johnston, Huckaba, Nance, Hixon-Oldfather, Staley-Kerber, Leeway) ──
      if (mixedAna && mixedAna.metrics.length > 0) {
        const mixedRows: PptxGenJS.TableRow[] = mixedAna.metrics.map((m) => {
          const isDeficit = typeof m.value === 'number' && m.value < 0 && m.key.includes('DISC');
          return [
            tc(isAr ? m.labelAr : m.labelEn, { bold: true, color: C.navy }),
            tc(m.formulaDesc || '—', { color: C.slate600 }),
            tc(m.normRange || '—', { align: 'center', color: C.slate600 }),
            tc(m.value !== null ? `${m.value} ${m.unit}` : '—', {
              bold: true,
              align: 'center',
              fill: { color: isDeficit ? C.roseBg : C.emeraldBg },
              color: isDeficit ? C.rose : C.emerald,
            }),
            tc(m.interpretation || '—', { color: isDeficit ? C.rose : C.slate900 }),
          ];
        });

        const mixedChunks = paginateRows(mixedRows, 12);
        mixedChunks.forEach((chunk, mIdx) => {
          const sMix = pptx.addSlide();
          addHeaderFooter(
            sMix,
            `${t('تحاليل الإطباق المختلط الشاملة (Mixed Dentition Analyses)', 'Mixed Dentition Space & Radiographic Prediction Suite')}${mixedChunks.length > 1 ? ` (${mIdx + 1}/${mixedChunks.length})` : ''}`,
            'Space Available · Moyers · Tanaka-Johnston · Huckaba · Nance · Hixon-Oldfather · Staley-Kerber · Leeway',
          );
          const head: PptxGenJS.TableRow = [
            tc(t('تحليل الإطباق المختلط', 'Mixed Dentition Method'), { bold: true, fill: { color: C.teal }, color: C.white }),
            tc(t('المعادلة / المرجع', 'Formula / Quadrants'), { bold: true, fill: { color: C.teal }, color: C.white }),
            tc(t('المتوقع / المرجع', 'Predicted / Norm'), { bold: true, align: 'center', fill: { color: C.teal }, color: C.white }),
            tc(t('القيمة / الفرق', 'Result / Disc.'), { bold: true, align: 'center', fill: { color: C.teal }, color: C.white }),
            tc(t('الاستنتاج السريري', 'Clinical Interpretation'), { bold: true, fill: { color: C.teal }, color: C.white }),
          ];
          sMix.addTable([head, ...chunk], {
            x: 0.45,
            y: 0.95,
            w: 12.43,
            colW: [3.15, 2.75, 1.85, 1.3, 3.38],
            fontSize: 9.0,
            fontFace: FONT,
            color: C.slate900,
            fill: { color: C.white },
            border: { pt: 0.5, color: C.slate200 },
            valign: 'middle',
          });
        });
      }

      // ── Slide 10E: 3D Digital Scanner & CBCT 3D Measurements (if present) ──
      if (meshAna?.scannerMetrics?.length || cbctAna?.cbctFindings?.measurements?.length) {
        const s3d = pptx.addSlide();
        addHeaderFooter(
          s3d,
          t('قياسات النماذج الرقمية ثلاثية الأبعاد والأشعة المقطعية (3D / CBCT)', '3D Digital Model Scanner & CBCT Volumetric Measurements'),
          t('التحاليل الرقمية ثلاثية الأبعاد', '3D SCANNER & CBCT ANALYSES'),
        );
        const rows3d: PptxGenJS.TableRow[] = [
          [
            tc(t('المصدر', 'Modality'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('القياس', 'Measurement'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('القيمة', 'Value'), { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
            tc(t('المستوى / التفاصيل', 'Plane / Notes'), { bold: true, fill: { color: C.navy }, color: C.white }),
          ],
          ...(meshAna?.scannerMetrics ?? []).map((sm) =>
            trRow(t('الماسح 3D', '3D Mesh Scanner'), isAr ? sm.labelAr : sm.labelEn, `${sm.value} ${sm.unit}`, meshAna?.templateName || 'STL/OBJ'),
          ),
          ...(cbctAna?.cbctFindings?.measurements ?? []).map((cm) =>
            trRow(`CBCT (${cm.plane})`, cm.label, `${cm.value} ${cm.unit}`, `${cm.kind} · ${cbctAna?.cbctFindings?.region || ''}`),
          ),
        ];
        s3d.addTable(rows3d.slice(0, 13), {
          x: 0.45,
          y: 0.96,
          w: 12.43,
          colW: [2.2, 4.5, 1.8, 3.93],
          fontSize: 9.6,
          fontFace: FONT,
          color: C.slate900,
          fill: { color: C.white },
          border: { pt: 0.5, color: C.slate200 },
        });
      }
    }

    // ── 11. FORMAL DIAGNOSIS & COMPLETE PROBLEM LIST (PDF Slide 17) ───────────
    if (cfg.id === 'diagnosis') {
      const diag = patient.diagnosis;
      const probRows: PptxGenJS.TableRow[] = syncedProblems.map((p, idx) => {
        const catMeta = CATEGORY_LABELS[p.category] || CATEGORY_LABELS.other;
        const prioColor = p.priority === 'high' ? C.rose : p.priority === 'medium' ? C.amber : C.slate600;
        const evidenceStr = p.evidenceLinks.map((e) => e.label).join(' · ');
        return [
          tc(String(idx + 1), { bold: true, align: 'center' }),
          tc(isAr ? catMeta.ar : catMeta.en, { bold: true, align: 'center', fill: { color: catMeta.bg }, color: catMeta.color }),
          tc(p.title, { bold: true }),
          tc([p.description, evidenceStr].filter(Boolean).join(' — ') || '—'),
          tc(p.priority.toUpperCase(), { bold: true, align: 'center', color: prioColor }),
        ];
      });

      const firstPageCap = 6;
      const restPageCap = 11;
      const firstChunk = probRows.slice(0, firstPageCap);
      const restChunks = paginateRows(probRows.slice(firstPageCap), restPageCap);
      const allProblemPages = [firstChunk, ...restChunks];

      allProblemPages.forEach((chunk, pIdx) => {
        const slide = pptx.addSlide();
        addHeaderFooter(
          slide,
          `${t('التشخيص السريري الشامل وقائمة المشكلات', 'Formal Diagnosis & Complete Problem List')}${allProblemPages.length > 1 ? ` (${pIdx + 1}/${allProblemPages.length})` : ''}`,
          t('التشخيص وقائمة المشكلات', 'DIAGNOSIS & PROBLEM LIST'),
        );

        let tableStartY = 0.96;
        if (pIdx === 0) {
          const cards = [
            { label: t('التصنيف الهيكلي (Skeletal)', 'Skeletal Classification'), val: diag.skeletalClass || '—', border: C.rose },
            { label: t('التصنيف السني (Angle Dental)', 'Dental Malocclusion'), val: diag.dentalClass || '—', border: C.teal },
            { label: t('النمط العمودي (Vertical)', 'Vertical Growth Pattern'), val: diag.verticalPattern || '—', border: C.orange },
          ];
          cards.forEach((cItem, cIdx) => {
            const cx = 0.45 + cIdx * 4.22;
            slide.addShape(pptx.ShapeType.rect, {
              x: cx,
              y: 0.94,
              w: 3.98,
              h: 0.84,
              fill: { color: C.white },
              line: { color: cItem.border, width: 1.5 },
            });
            slide.addText(cItem.label, { x: cx + 0.12, y: 0.99, w: 3.74, h: 0.24, fontSize: 8.8, bold: true, color: C.slate600, fontFace: FONT, align: isAr ? 'right' : 'left' });
            slide.addText(cItem.val, { x: cx + 0.12, y: 1.25, w: 3.74, h: 0.44, fontSize: 10.6, bold: true, color: C.navy, fontFace: FONT, align: isAr ? 'right' : 'left' });
          });

          slide.addShape(pptx.ShapeType.rect, {
            x: 0.45,
            y: 1.9,
            w: 12.43,
            h: 1.06,
            fill: { color: C.tealBg },
            line: { color: C.teal, width: 1.2 },
          });
          const fullDiagNarrative = [diag.clinicalInterpretation, diag.objectiveFindingsSummary].filter(Boolean).join('  |  ') || '—';
          slide.addText(`${t('ملخص التشخيص السريري (DIAGNOSIS):', 'FORMAL CLINICAL DIAGNOSIS:')}\n${fullDiagNarrative}`, {
            x: 0.62,
            y: 1.97,
            w: 12.1,
            h: 0.92,
            fontSize: 9.8,
            color: C.slate900,
            fontFace: FONT,
            valign: 'top',
            align: isAr ? 'right' : 'left',
          });
          tableStartY = 3.08;
        }

        if (chunk.length > 0) {
          const headRow: PptxGenJS.TableRow = [
            tc('#', { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
            tc(t('الفئة', 'Category'), { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
            tc(t('المشكلة المسجلة / المستخرجة', 'Problem Statement'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('الوصف والدليل التشخيصي', 'Clinical Evidence & Findings'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('الأولوية', 'Priority'), { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
          ];
          slide.addTable([headRow, ...chunk], {
            x: 0.45,
            y: tableStartY,
            w: 12.43,
            colW: [0.5, 1.35, 4.25, 5.28, 1.05],
            fontSize: 9.1,
            fontFace: FONT,
            color: C.slate900,
            fill: { color: C.white },
            border: { pt: 0.5, color: C.slate200 },
            valign: 'middle',
          });
        }
      });
    }

    // ── 12. NUMBERED TREATMENT OBJECTIVES (PDF Slide 18) ──────────────────────
    if (cfg.id === 'objectives') {
      const goals = patient.treatmentPlan.goals;
      const coreObjectives: Array<{ title: string; detail: string }> = [
        ...goals.map((g) => ({
          title: g.title,
          detail: [
            g.targetMetric && `${t('المؤشر المستهدف', 'Target')}: ${g.targetMetric}`,
            g.executionStage && `${t('المرحلة', 'Stage')}: ${g.executionStage}`,
          ]
            .filter(Boolean)
            .join('   |   '),
        })),
      ];

      // Ensure comprehensive conference objectives covering Facial, Smile, Skeletal/Dental Class I, OJ/OB & Retention
      const stdAdditions = [
        {
          check: /profile|بروفايل|شفاه|lip/i,
          title: t('الحفاظ على توازن البروفايل الوجهي أو تحسينه مع دعم طبيعي للشفاه', 'Maintain or improve facial profile balance & harmonious lip support'),
          detail: t('تجنب الإرجاع المفرط أو البروز غير المرغوب للقواطع', 'Controlled incisor torque and anteroposterior lip posture'),
        },
        {
          check: /smile|ابتسام|midline|خط متوسط/i,
          title: t('تحسين جمالية قوس الابتسامة ومطابقة الخطوط المتوسطة السنية مع الوجه', 'Improve smile esthetics & align dental midlines with facial midline'),
          detail: t('قوس ابتسامة متناغم مع الشفة السفلى وامتلاء عرضي متوازن', 'Consonant smile arc & symmetric transverse buccal display'),
        },
        {
          check: /molar|canine|class i|أرحاء|أنياب|صنف أول/i,
          title: t('تحقيق علاقة أنياب وأرحاء صنف أول (Class I) ثنائية الجانب', 'Achieve bilateral Class I Molar and Canine relationships'),
          detail: t('تواشج حدبي مستقر وإرشاد نابي وظيفي دون تداخلات', 'Solid cusp-embrasure interdigitation & canine guidance'),
        },
        {
          check: /overjet|overbite|بروز|عميق|تغطية/i,
          title: t('تحقيق بروز أفقي (Overjet) وتغطية عمودية (Overbite) ضمن الحدود المثالية', 'Establish ideal Overjet (2–3 mm) and Overbite (20–30%)'),
          detail: t('تسطيح قوس سبي وتأمين إرشاد قاطعي أمامي سليم', 'Level Curve of Spee & establish functional anterior guidance'),
        },
        {
          check: /retent|تثبيت|استقرار|stabil/i,
          title: t('توازي الجذور شعاعياً وتحقيق استقرار طويل الأمد ببروتوكول التثبيت', 'Achieve radiographic root parallelism & long-term post-treatment stability'),
          detail: `${t('المثبتات المخططة:', 'Retention:')} ${patient.retention.upperRetainerType || '—'} / ${patient.retention.lowerRetainerType || '—'}`,
        },
      ];

      const combinedText = coreObjectives.map((o) => o.title).join(' ');
      for (const add of stdAdditions) {
        if (!add.check.test(combinedText)) {
          coreObjectives.push({ title: add.title, detail: add.detail });
        }
      }

      const objChunks = paginateRows(coreObjectives, 7);
      objChunks.forEach((chunk, pageIdx) => {
        const slide = pptx.addSlide();
        addHeaderFooter(
          slide,
          `${t('الأهداف العلاجية المرقّمة (Treatment Objectives)', 'Treatment Objectives')}${objChunks.length > 1 ? ` (${pageIdx + 1}/${objChunks.length})` : ''}`,
          t('الأهداف العلاجية', 'TREATMENT OBJECTIVES'),
        );

        chunk.forEach((item, idx) => {
          const globalNum = pageIdx * 7 + idx + 1;
          const yPos = 1.0 + idx * 0.84;
          slide.addShape(pptx.ShapeType.rect, {
            x: 0.45,
            y: yPos,
            w: 12.43,
            h: 0.72,
            fill: { color: C.white },
            line: { color: C.slate200, width: 1 },
          });
          slide.addShape(pptx.ShapeType.rect, {
            x: isAr ? 12.18 : 0.45,
            y: yPos,
            w: 0.7,
            h: 0.72,
            fill: { color: C.teal },
          });
          slide.addText(String(globalNum), {
            x: isAr ? 12.18 : 0.45,
            y: yPos + 0.14,
            w: 0.7,
            h: 0.44,
            fontSize: 15,
            bold: true,
            color: C.white,
            align: 'center',
            fontFace: FONT,
          });
          slide.addText(item.title, {
            x: isAr ? 0.65 : 1.32,
            y: item.detail ? yPos + 0.08 : yPos + 0.19,
            w: 10.7,
            h: 0.34,
            fontSize: 11.5,
            bold: true,
            color: C.navy,
            fontFace: FONT,
            align: isAr ? 'right' : 'left',
          });
          if (item.detail) {
            slide.addText(item.detail, {
              x: isAr ? 0.65 : 1.32,
              y: yPos + 0.41,
              w: 10.7,
              h: 0.24,
              fontSize: 9.2,
              color: C.slate600,
              fontFace: FONT,
              align: isAr ? 'right' : 'left',
            });
          }
        });
      });
    }

    // ── 13. COMPLETE TREATMENT PLAN MATRIX — EVERY PROBLEM MAPPED! (PDF Slides 19–20) ──
    if (cfg.id === 'plan_matrix') {
      const plan = patient.treatmentPlan;
      const goalsByProbId = new Map<string, TreatmentGoal[]>();
      for (const g of plan.goals) {
        const list = goalsByProbId.get(g.problemId) || [];
        list.push(g);
        goalsByProbId.set(g.problemId, list);
      }

      const usedGoalIds = new Set<string>();
      const allMatrixRows: PptxGenJS.TableRow[] = [];

      // Guarantee a dedicated row for EVERY SINGLE active problem in syncedProblems!
      syncedProblems.forEach((prob, pIdx) => {
        const linkedGoals = goalsByProbId.get(prob.id) || [];
        const catMeta = CATEGORY_LABELS[prob.category] || CATEGORY_LABELS.other;
        if (linkedGoals.length > 0) {
          linkedGoals.forEach((lg) => {
            usedGoalIds.add(lg.id);
            allMatrixRows.push([
              tc(`${pIdx + 1}. ${prob.title}`, { bold: true, color: C.navy, fill: { color: catMeta.bg } }),
              tc(`${lg.title}${lg.targetMetric ? `\n(${lg.targetMetric})` : ''}`),
              tc(`${lg.plannedProcedure || '—'}${lg.executionStage ? `\n[${lg.executionStage}]` : ''}`),
            ]);
          });
        } else {
          const synth = synthesizePlanForProblem(prob, plan.mechanotherapy, isAr);
          allMatrixRows.push([
            tc(`${pIdx + 1}. ${prob.title}`, { bold: true, color: C.navy, fill: { color: catMeta.bg } }),
            tc(synth.planText),
            tc(synth.strategyText),
          ]);
        }
      });

      // Include any extra standalone TreatmentGoals whose problemId wasn't in syncedProblems
      for (const g of plan.goals) {
        if (!usedGoalIds.has(g.id)) {
          allMatrixRows.push([
            tc(g.problemId || t('هدف علاجي إضافي', 'Additional Clinical Goal'), { bold: true, color: C.navy }),
            tc(`${g.title}${g.targetMetric ? ` (${g.targetMetric})` : ''}`),
            tc(`${g.plannedProcedure || '—'}${g.executionStage ? ` [${g.executionStage}]` : ''}`),
          ]);
        }
      }

      const matrixPages = paginateRows(allMatrixRows, 6);
      const totalMatrixSlides = Math.max(1, matrixPages.length);

      for (let mIdx = 0; mIdx < totalMatrixSlides; mIdx++) {
        const slide = pptx.addSlide();
        const isLastPage = mIdx === totalMatrixSlides - 1;
        addHeaderFooter(
          slide,
          `${t('مصفوفة خطة العلاج والاستراتيجيات لكل مشكلة', 'Treatment Plan & Clinical Strategies Matrix')}${totalMatrixSlides > 1 ? ` (${mIdx + 1}/${totalMatrixSlides})` : ''}`,
          t('المشكلة ← الهدف العلاجي ← الاستراتيجية البيوميكانيكية', 'PROBLEM LIST → TREATMENT PLAN → STRATEGIES'),
        );

        const chunk = matrixPages[mIdx] || [];
        if (chunk.length > 0) {
          const head: PptxGenJS.TableRow = [
            tc(t('قائمة المشاكل (Problem List)', 'Problem List'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('خطة العلاج والهدف (Treatment Plan)', 'Treatment Plan / Goal'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('الاستراتيجيات والبيوميكانيك (Strategies)', 'Clinical Strategies & Biomechanics'), { bold: true, fill: { color: C.navy }, color: C.white }),
          ];
          slide.addTable([head, ...chunk], {
            x: 0.45,
            y: 0.94,
            w: 12.43,
            colW: [3.65, 4.05, 4.73],
            fontSize: 9.2,
            fontFace: FONT,
            color: C.slate900,
            fill: { color: C.white },
            border: { pt: 0.5, color: C.slate200 },
            valign: 'middle',
          });
        }

        if (isLastPage) {
          const selectedAlt = plan.alternatives.find((a) => a.isSelected);
          const otherAlts = plan.alternatives.filter((a) => !a.isSelected).map((a) => a.title).join('  |  ');
          slide.addShape(pptx.ShapeType.rect, {
            x: 0.45,
            y: 5.75,
            w: 12.43,
            h: 1.24,
            fill: { color: C.tealBg },
            line: { color: C.teal, width: 1.2 },
          });
          slide.addText(
            [
              `${t('الخطة المعتمدة:', 'Approved Treatment Plan:')} ${selectedAlt ? selectedAlt.title : t('الخطة الأساسية الشاملة', 'Comprehensive Orthodontic Plan')}   ·   ${t('المدة التقديرية:', 'Est. Duration:')} ${plan.estimatedDurationMonths ?? '—'} ${t('شهراً', 'months')}`,
              selectedAlt?.rationale ? `${t('التعليل السريري:', 'Clinical Rationale:')} ${selectedAlt.rationale}` : '',
              otherAlts ? `${t('البدائل التي نوقشت:', 'Alternatives Considered:')} ${otherAlts}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
            {
              x: 0.65,
              y: 5.83,
              w: 12.0,
              h: 1.08,
              fontSize: 9.4,
              color: C.slate900,
              fontFace: FONT,
              valign: 'top',
              align: isAr ? 'right' : 'left',
            },
          );
        }
      }
    }

    // ── 14. DETAILED BIOMECHANICS & MECHANOTHERAPY (3 CONFERENCE SLIDES — PDF Slides 21–24) ──
    if (cfg.id === 'mechanotherapy') {
      const mech = patient.treatmentPlan.mechanotherapy;
      const phases = patient.treatmentPlan.phases;
      const fdiEntries = Object.values(patient.clinicalExam.fdiChart || {});
      const plannedExtractions = fdiEntries.filter((e) => e.status === 'extract_planned').map((e) => `#${e.fdi}`);

      const uWires = mech.wireSequenceUpper?.length ? mech.wireSequenceUpper : mech.wireSequence;
      const lWires = mech.wireSequenceLower?.length ? mech.wireSequenceLower : mech.wireSequence;

      const secondaryNames = (mech.secondaryAppliances ?? []).map(
        (sa) => `${isAr ? sa.nameAr : sa.nameEn} (${sa.arch}) — ${sa.activationProtocol || sa.status}`,
      );
      const auxNames = [
        ...(mech.auxiliaryItems ?? []).map(
          (ax) => `${isAr ? ax.nameAr : ax.nameEn}${ax.site ? ` @ ${ax.site}` : ''}${ax.spec ? ` [${ax.spec}]` : ''}`,
        ),
        ...mech.auxiliaries,
      ];

      // ── Slide 14A: Case Prep / Extractions, Anchorage, Strap-Up & Stage 1 Leveling & Alignment (PDF Slide 21) ──
      const sBio1 = pptx.addSlide();
      addHeaderFooter(
        sBio1,
        t('البيوميكانيك والميكانيكا العلاجية (1/3): التجهيز، الارتكاز، والمرحلة الأولى', 'Mechanotherapy & Biomechanics (1/3) — Strap-Up, Anchorage & Leveling'),
        t('بروتوكول البيوميكانيك · التجهيز والرصف', 'BIOMECHANICS · STRAP-UP & STAGE 1'),
      );

      // Left Card: Extractions/Referrals, Anchorage & Strap-Up
      sBio1.addShape(pptx.ShapeType.rect, {
        x: 0.45,
        y: 0.96,
        w: 5.95,
        h: 5.98,
        fill: { color: C.white },
        line: { color: C.navy, width: 1.4 },
      });
      sBio1.addShape(pptx.ShapeType.rect, { x: 0.45, y: 0.96, w: 5.95, h: 0.48, fill: { color: C.navy } });
      sBio1.addText(t('التجهيز والارتكاز وتركيب الحاصرات (STRAP-UP & ANCHORAGE)', 'CASE PREP, ANCHORAGE & STRAP-UP'), {
        x: 0.6,
        y: 1.02,
        w: 5.65,
        h: 0.36,
        fontSize: 10.5,
        bold: true,
        color: C.white,
        fontFace: FONT,
        align: isAr ? 'right' : 'left',
      });

      const strapUpBody = [
        `• ${t('الإحالات / الخلع العلاجي:', 'Referrals & Extractions:')} ${
          plannedExtractions.length > 0
            ? `${t('خلع تقويمي مخطط لـ', 'Planned extraction of')} ${plannedExtractions.join(', ')}`
            : patient.treatmentPlan.referrals.join(' · ') || t('خطة بدون خلع (Non-extraction / Space management)', 'Non-extraction / Conservative arch management')
        }`,
        `\n• ${t('خطة الارتكاز البيوميكانيكي (ANCHORAGE):', 'ANCHORAGE PLAN:')}\n  ${mech.anchoragePlan || '—'}`,
        `\n• ${t('نظام الحاصرات والأنابيب (STRAP-UP):', 'STRAP-UP SPECIFICATION:')}\n  - ${t('الوصفة والشق:', 'Prescription & Slot:')} ${mech.bracketSlot || mech.bracketPrescription || '0.022" MBT'}\n  - ${t('الأقواس:', 'Arches:')} ${mech.arches || 'Upper & Lower Complete Bonding (7–7 / 6–6)'}`,
        secondaryNames.length > 0 ? `\n• ${t('الأجهزة الثانوية المساندة:', 'Secondary Appliances:')}\n  - ${secondaryNames.join('\n  - ')}` : '',
        auxNames.length > 0 ? `\n• ${t('الوسائل المساعدة والزرعات (TADs / Auxiliaries):', 'Auxiliaries & TADs:')}\n  - ${auxNames.slice(0, 4).join('\n  - ')}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      sBio1.addText(strapUpBody, {
        x: 0.65,
        y: 1.56,
        w: 5.55,
        h: 5.2,
        fontSize: 9.8,
        color: C.slate900,
        fontFace: FONT,
        valign: 'top',
        align: isAr ? 'right' : 'left',
      });

      // Right Card: Stage 1 Leveling & Alignment (Upper arch & Lower arch)
      sBio1.addShape(pptx.ShapeType.rect, {
        x: 6.65,
        y: 0.96,
        w: 6.23,
        h: 5.98,
        fill: { color: C.white },
        line: { color: C.teal, width: 1.4 },
      });
      sBio1.addShape(pptx.ShapeType.rect, { x: 6.65, y: 0.96, w: 6.23, h: 0.48, fill: { color: C.teal } });
      sBio1.addText(
        phases[0]?.name || t('المرحلة الأولى: الرصف والتسوية (LEVELLING & ALIGNMENT)', 'STAGE 1: LEVELING AND ALIGNMENT'),
        {
          x: 6.8,
          y: 1.02,
          w: 5.9,
          h: 0.36,
          fontSize: 10.5,
          bold: true,
          color: C.white,
          fontFace: FONT,
          align: isAr ? 'right' : 'left',
        },
      );

      const levelWiresU = uWires.slice(0, Math.max(2, Math.ceil(uWires.length * 0.5))).join('  →  ') || '0.012 / 0.014 NiTi  →  0.016 NiTi  →  0.016×0.022 NiTi';
      const levelWiresL = lWires.slice(0, Math.max(2, Math.ceil(lWires.length * 0.5))).join('  →  ') || '0.012 / 0.014 NiTi  →  0.016 NiTi  →  0.016×0.022 NiTi';

      const stage1Body = [
        `${t('الأهداف المرحلية:', 'Stage Objectives:')}\n${phases[0]?.objectives || t('إلغاء الدورانات، فك التراكب الأولي، تنسيق القوسين، والبدء بتسطيح قوس سبي بقوى خفيفة مستمرة.', 'Derotation, initial decrowding, arch coordination, and initial Curve of Spee leveling with light continuous forces.')}`,
        `\n• ${t('القوس العلوي (Upper Arch):', 'Upper Arch:')}\n  - ${t('تسلسل الأسلاك:', 'Wire Progression:')} ${levelWiresU}\n  - ${t('الميكانيكا:', 'Biomechanics:')} ${t('ربط تدريجي للأسنان المنزاحة، ربط خلفي Figure-8 لحفظ الارتكاز، وثني النهايات الوحشية (Cinch-back) لمنع البروز الأمامي.', 'Progressive engagement of displaced teeth, posterior Figure-8 laceback/tie-back as indicated, and distal cinch-back.')}`,
        `\n• ${t('القوس السفلي (Lower Arch):', 'Lower Arch:')}\n  - ${t('تسلسل الأسلاك:', 'Wire Progression:')} ${levelWiresL}\n  - ${t('الميكانيكا:', 'Biomechanics:')} ${t('تسوية الحواف القاطعة، البدء بتسطيح قوس سبي، ورفع العضة عند وجود تداخل إطباقي أمامي مع الحاصرات.', 'Leveling incisal edges, progressive Curve of Spee leveling, and bite disclusion if deep overbite impinges on lower brackets.')}`,
      ].join('\n');

      sBio1.addText(stage1Body, {
        x: 6.85,
        y: 1.56,
        w: 5.83,
        h: 5.2,
        fontSize: 9.8,
        color: C.slate900,
        fontFace: FONT,
        valign: 'top',
        align: isAr ? 'right' : 'left',
      });

      // ── Slide 14B: Stage 2 Working Phase — Space Closure, Canine/Anterior Retraction & Sagittal Elastics (PDF Slides 22–23) ──
      const sBio2 = pptx.addSlide();
      addHeaderFooter(
        sBio2,
        t('البيوميكانيك والميكانيكا العلاجية (2/3): مرحلة العمل وإغلاق المسافات وتصحيح العلاقة السهمية', 'Mechanotherapy & Biomechanics (2/3) — Working Phase, Space Closure & Torque'),
        t('بروتوكول البيوميكانيك · مرحلة العمل وإغلاق المسافات', 'BIOMECHANICS · STAGE 2 WORKING & SPACE CLOSURE'),
      );

      const workWiresU = uWires.slice(Math.floor(uWires.length * 0.4)).join('  →  ') || '0.017×0.025 NiTi  →  0.017×0.025 SS  →  0.019×0.025 SS';
      const workWiresL = lWires.slice(Math.floor(lWires.length * 0.4)).join('  →  ') || '0.017×0.025 NiTi  →  0.017×0.025 SS  →  0.019×0.025 SS';

      sBio2.addShape(pptx.ShapeType.rect, { x: 0.45, y: 0.96, w: 6.05, h: 4.35, fill: { color: C.white }, line: { color: C.orange, width: 1.4 } });
      sBio2.addShape(pptx.ShapeType.rect, { x: 0.45, y: 0.96, w: 6.05, h: 0.46, fill: { color: C.orange } });
      sBio2.addText(t('بيوميكانيك القوس العلوي (UPPER ARCH MECHANICS)', 'UPPER ARCH WORKING BIOMECHANICS'), {
        x: 0.6,
        y: 1.01,
        w: 5.75,
        h: 0.36,
        fontSize: 10.5,
        bold: true,
        color: C.navy,
        fontFace: FONT,
        align: isAr ? 'right' : 'left',
      });
      sBio2.addText(
        `• ${t('أسلاك العمل الصلبة:', 'Working Archwires:')} ${workWiresU}\n\n` +
          `• ${t('إغلاق المسافات / الإرجاع الأمامي:', 'Space Closure & Retraction Mechanics:')}\n  ${phases[1]?.objectives || t('ميكانيكا انزلاقية مضبوطة الاحتكاك على سلك 0.019×0.025 SS مزود بخطاطيف مضغوطة (Crimpable Hooks) وحفظ عزم الجذور الحنكي (Palatal Root Torque).', 'Controlled sliding/loop mechanics on 0.019×0.025 SS archwire with crimpable hooks between lateral & canine, maintaining palatal root torque.')}\n\n` +
          `• ${t('وحدة الارتكاز العلوي:', 'Maxillary Anchorage Unit:')} ${mech.anchoragePlan || t('ربط الأضراس والضواحك Figure-8 مع دعم الارتكاز الخلفي.', 'Figure-8 posterior consolidation (6–5) & anchorage reinforcement.')}`,
        {
          x: 0.65,
          y: 1.54,
          w: 5.65,
          h: 3.62,
          fontSize: 9.8,
          color: C.slate900,
          fontFace: FONT,
          valign: 'top',
          align: isAr ? 'right' : 'left',
        },
      );

      sBio2.addShape(pptx.ShapeType.rect, { x: 6.83, y: 0.96, w: 6.05, h: 4.35, fill: { color: C.white }, line: { color: C.navy, width: 1.4 } });
      sBio2.addShape(pptx.ShapeType.rect, { x: 6.83, y: 0.96, w: 6.05, h: 0.46, fill: { color: C.navy } });
      sBio2.addText(t('بيوميكانيك القوس السفلي (LOWER ARCH MECHANICS)', 'LOWER ARCH WORKING BIOMECHANICS'), {
        x: 6.98,
        y: 1.01,
        w: 5.75,
        h: 0.36,
        fontSize: 10.5,
        bold: true,
        color: C.white,
        fontFace: FONT,
        align: isAr ? 'right' : 'left',
      });
      sBio2.addText(
        `• ${t('أسلاك العمل الصلبة:', 'Working Archwires:')} ${workWiresL}\n\n` +
          `• ${t('التحكم العمودي والسهمي:', 'Vertical & Sagittal Control:')}\n  ${t('تسطيح كامل لقوس سبي عبر Reverse Curve في سلك الفولاذ المستطيل، ضبط ميلان القواطع السفلية (IMPA)، وإغلاق المسافات المتبقية بسلسلة مرنة خفيفة القوة (150 غ).', 'Complete Curve of Spee leveling via flat/reverse-curve rectangular SS wire, IMPA axial control, and light elastomeric chain space consolidation (~150 g).')}\n\n` +
          `• ${t('حماية الارتكاز والنسج اللثوية:', 'Anchorage & Periodontal Control:')} ${t('ربط خلفي محكم ومنع الميلان الدهليزي المفرط للقواطع السفلية.', 'Posterior Figure-8 tie-back & prevention of excessive lower incisor proclination.')}`,
        {
          x: 7.03,
          y: 1.54,
          w: 5.65,
          h: 3.62,
          fontSize: 9.8,
          color: C.slate900,
          fontFace: FONT,
          valign: 'top',
          align: isAr ? 'right' : 'left',
        },
      );

      // Bottom Full-Width Force Vector & Intermaxillary Elastics Box
      sBio2.addShape(pptx.ShapeType.rect, {
        x: 0.45,
        y: 5.48,
        w: 12.43,
        h: 1.48,
        fill: { color: C.tealBg },
        line: { color: C.teal, width: 1.2 },
      });
      sBio2.addText(
        `${t('بروتوكول المطاط بين الفكي ومتجهات القوة (INTERMAXILLARY ELASTICS & FORCE VECTORS):', 'INTERMAXILLARY ELASTICS & BIOMECHANICAL NOTES:')}\n` +
          `• ${t('المطاط المعتمد:', 'Elastics Protocol:')} ${mech.elasticsProtocol || t('حسب استجابة الإطباق السهمي والخط المتوسط', 'Prescribed per sagittal molar/canine & midline response')}\n` +
          (!excludeInternalNotes && mech.notes ? `• ${t('ملاحظات بيوميكانيكية خاصة:', 'Clinician Biomechanics Notes:')} ${mech.notes}` : ''),
        {
          x: 0.65,
          y: 5.58,
          w: 12.0,
          h: 1.28,
          fontSize: 9.8,
          color: C.slate900,
          fontFace: FONT,
          valign: 'top',
          align: isAr ? 'right' : 'left',
        },
      );

      // ── Slide 14C: Stage 3 Finishing, Detailing & Retention Biomechanics (PDF Slide 24) ──
      const sBio3 = pptx.addSlide();
      addHeaderFooter(
        sBio3,
        t('البيوميكانيك والميكانيكا العلاجية (3/3): مرحلة الإنهاء الدقيق والتثبيت (Finishing & Retention)', 'Mechanotherapy & Biomechanics (3/3) — Finishing, Settling & Retention'),
        t('بروتوكول البيوميكانيك · الإنهاء والتثبيت', 'BIOMECHANICS · STAGE 3 FINISHING & RETENTION'),
      );

      sBio3.addShape(pptx.ShapeType.rect, { x: 0.45, y: 0.96, w: 6.05, h: 5.98, fill: { color: C.white }, line: { color: C.teal, width: 1.4 } });
      sBio3.addShape(pptx.ShapeType.rect, { x: 0.45, y: 0.96, w: 6.05, h: 0.48, fill: { color: C.teal } });
      sBio3.addText(
        phases[2]?.name || t('المرحلة الثالثة: الإنهاء وتواشج الإطباق (FINISHING & SETTLING)', 'STAGE 3: FINISHING & OCCLUSAL SETTLING'),
        {
          x: 0.6,
          y: 1.02,
          w: 5.75,
          h: 0.36,
          fontSize: 10.5,
          bold: true,
          color: C.white,
          fontFace: FONT,
          align: isAr ? 'right' : 'left',
        },
      );
      sBio3.addText(
        `• ${t('القوس العلوي (Upper Arch):', 'Upper Arch Finishing:')}\n  ${t('سلك 0.019×0.025 TMA / SS مع انحناءات التفصيل من الرتبة الأولى والثانية والثالثة (1st, 2nd & 3rd order artistic bends) لضبط السمت اللثوي وقوس الابتسامة.', '0.019×0.025 TMA / SS or 0.016 SS with 1st, 2nd & 3rd order detailing bends for gingival zeniths and consonant smile arc.')}\n\n` +
          `• ${t('القوس السفلي (Lower Arch):', 'Lower Arch Finishing:')}\n  ${t('تثبيت عرض القوس بين الأنياب (Intercanine Width)، ضبط نقاط التماس الأمامية، وتقييم البرد التجميلي الدقيق لفرق بولتون عند الحاجة.', 'Preserve original mandibular intercanine width, finalize anterior contact points, and perform final Bolton/IPR equilibration if needed.')}\n\n` +
          `• ${t('المطاطات العمودية للتواشج (Settling Elastics):', 'Vertical Settling & Root Parallelism:')}\n  ${phases[2]?.objectives || t('أخذ أشعة بانوراما مرحلية للتأكد من توازي الجذور (Panoramic Root Parallelism)، وتطبيق مطاطات مثلثية/صندوقية خفيفة لتعميق التواشج الحدبي الخلفي.', 'Progress panoramic X-ray to verify root parallelism, followed by light triangular/box settling elastics (3/16", 3.5 oz) for posterior interdigitation.')}`,
        {
          x: 0.65,
          y: 1.56,
          w: 5.65,
          h: 5.2,
          fontSize: 9.8,
          color: C.slate900,
          fontFace: FONT,
          valign: 'top',
          align: isAr ? 'right' : 'left',
        },
      );

      sBio3.addShape(pptx.ShapeType.rect, { x: 6.83, y: 0.96, w: 6.05, h: 5.98, fill: { color: C.white }, line: { color: C.navy, width: 1.4 } });
      sBio3.addShape(pptx.ShapeType.rect, { x: 6.83, y: 0.96, w: 6.05, h: 0.48, fill: { color: C.navy } });
      sBio3.addText(t('خطة التثبيت ومنع الانتكاس (RETENTION DESIGN)', 'RETENTION APPLIANCE & STABILITY PROTOCOL'), {
        x: 6.98,
        y: 1.02,
        w: 5.75,
        h: 0.36,
        fontSize: 10.5,
        bold: true,
        color: C.white,
        fontFace: FONT,
        align: isAr ? 'right' : 'left',
      });
      sBio3.addText(
        `• ${t('المثبت العلوي (Maxillary Retainer):', 'Maxillary Retainer:')}\n  ${patient.retention.upperRetainerType || t('مثبت شفاف (Essix) / هاولي مع تثبيت لساني عند وجود فلجة سابقة', 'Vacuum-formed Essix / Hawley retainer (plus bonded 2–2 if pre-treatment diastema)')}\n\n` +
          `• ${t('المثبت السفلي (Mandibular Retainer):', 'Mandibular Retainer:')}\n  ${patient.retention.lowerRetainerType || t('مثبت لساني ثابت ملصق من الناب للناب (3–3) + قالب شفاف ليلي', 'Fixed bonded lingual retainer (33–43) + Vacuum-formed overlay')}\n\n` +
          `• ${t('بروتوكول الارتداء والمتابعة:', 'Wear Regimen & Follow-Up:')}\n  ${patient.retention.wearProtocol || t('ارتداء كامل (22 ساعة/يوم) لأول 6 أشهر ثم ليلياً، مع زيارات متابعة دورية (1، 3، 6، 12 شهراً).', 'Full-time wear (22 hrs/day) for initial 6 months followed by nighttime wear; scheduled retention checks at 1, 3, 6 & 12 months.')}`,
        {
          x: 7.03,
          y: 1.56,
          w: 5.65,
          h: 5.2,
          fontSize: 9.8,
          color: C.slate900,
          fontFace: FONT,
          valign: 'top',
          align: isAr ? 'right' : 'left',
        },
      );
    }

    // ── 15. SEQUENTIAL SESSION PHOTOS, PROCEDURES & DEBONDING (EXACT CONFERENCE 5-PHOTO LAYOUT — PDF Slides 25–42!) ──
    if (cfg.id === 'adjustments') {
      const sortedSessions = [...patient.sessions].sort((a, b) => a.visitNumber - b.visitNumber);

      if (sortedSessions.length === 0) {
        const slide = pptx.addSlide();
        addHeaderFooter(
          slide,
          t('سجل الجلسات والشدات المتسلسلة (Sequential Adjustments)', 'Sequential Adjustments & Clinical Progress'),
          t('متابعة الجلسات العلاجية', 'SEQUENTIAL ADJUSTMENTS'),
        );
        slide.addText(t('لا توجد جلسات علاجية مسجلة حتى الآن.', 'No treatment adjustment sessions recorded yet.'), {
          x: 0.6,
          y: 3.0,
          w: 12.1,
          h: 0.8,
          fontSize: 14,
          color: C.slate600,
          align: 'center',
          fontFace: FONT,
        });
      } else {
        // 15A: Chronological Master Summary Table covering ALL visits & procedures
        const sesRows: PptxGenJS.TableRow[] = sortedSessions.map((ses) => [
          tc(`#${ses.visitNumber}`, { bold: true, align: 'center' }),
          tc(ses.date, { align: 'center' }),
          tc(ses.orthoPhase || ses.visitType, { align: 'center', bold: true, color: C.teal }),
          tc(`U: ${ses.archwireUpper || '—'}\nL: ${ses.archwireLower || '—'}`),
          tc(
            [
              ses.proceduresDone,
              ses.activationDetails && `(${ses.activationDetails})`,
              ses.elasticsInstructed && `[Elastics: ${ses.elasticsInstructed}]`,
              !excludeInternalNotes && ses.progressNotes ? `• ${ses.progressNotes}` : '',
            ]
              .filter(Boolean)
              .join('\n') || '—',
          ),
          tc(`${ses.photoIds.length} ${t('صور', 'photos')}\n(${ses.cooperationLevel})`, { align: 'center' }),
        ]);

        const sesChunks = paginateRows(sesRows, 7);
        sesChunks.forEach((chunk, idx) => {
          const slide = pptx.addSlide();
          addHeaderFooter(
            slide,
            `${t('سجل الجلسات والإجراءات المتسلسل الكامل', 'Chronological Adjustments & Procedures Log')}${sesChunks.length > 1 ? ` (${idx + 1}/${sesChunks.length})` : ''}`,
            t('ملخص كافة الزيارات والإجراءات', 'COMPLETE SESSIONS LOG'),
          );
          const head: PptxGenJS.TableRow = [
            tc('#', { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
            tc(t('التاريخ', 'Date'), { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
            tc(t('المرحلة', 'Phase'), { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
            tc(t('الأسلاك (علوي / سفلي)', 'Archwires (U / L)'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('الإجراءات المنفذة والتنشيط والمطاطات', 'Procedures Done, Activation & Elastics'), { bold: true, fill: { color: C.navy }, color: C.white }),
            tc(t('الصور / التعاون', 'Photos / Coop.'), { bold: true, align: 'center', fill: { color: C.navy }, color: C.white }),
          ];
          slide.addTable([head, ...chunk], {
            x: 0.45,
            y: 0.96,
            w: 12.43,
            colW: [0.55, 1.25, 1.2, 2.35, 5.83, 1.25],
            fontSize: 9.0,
            fontFace: FONT,
            color: C.slate900,
            fill: { color: C.white },
            border: { pt: 0.5, color: C.slate200 },
            valign: 'middle',
          });
        });

        // 15B: Dedicated Individual Slide per Session (EXACT 5-Photo Conference Layout from PDF Pages 25–42!)
        let routineCounter = 0;
        for (const ses of sortedSessions) {
          // Resolve session photos across all patient.media so session photos are ALWAYS rendered!
          const rawVisitPhotos = ses.photoIds
            .map((pid) => patient.media.find((m) => m.id === pid))
            .filter((m): m is MediaRecord => Boolean(m));

          if (rawVisitPhotos.length === 0 && sortedSessions.length > 6) {
            // Text-only sessions are already documented in the chronological table above when there are many visits
            continue;
          }

          if (ses.visitType !== 'bonding' && ses.visitType !== 'debond') {
            routineCounter++;
          }

          const visitHeading =
            ses.visitType === 'bonding'
              ? t(`تركيب الأجهزة والحاصرات (Strap-Up) — ${ses.date}`, `Strap-Up (Appliance Bonding) — ${ses.date}`)
              : ses.visitType === 'debond'
              ? t(`إزالة الأجهزة وإنهاء العلاج (Debonding) — ${ses.date}`, `Debonding & Completion — ${ses.date}`)
              : t(`متابعة الشدّة رقم ${routineCounter} (الزيارة #${ses.visitNumber}) — ${ses.date}`, `${ordinalEn(routineCounter)} Adjustment (Visit #${ses.visitNumber}) — ${ses.date}`);

          const phaseSubtitle =
            ses.orthoPhase === 'aligning'
              ? t('المرحلة 1: الرصف والتسوية', 'Stage 1: Leveling and Alignment')
              : ses.orthoPhase === 'working'
              ? t('المرحلة 2: العمل وإغلاق المسافات', 'Stage 2: Space Closure & Working Phase')
              : ses.orthoPhase === 'finishing'
              ? t('المرحلة 3: الإنهاء الدقيق', 'Stage 3: Finishing & Detailing')
              : ses.orthoPhase === 'retention'
              ? t('مرحلة التثبيت', 'Retention Phase')
              : `${t('زيارة', 'Visit')} #${ses.visitNumber}`;

          const vSlide = pptx.addSlide();
          addHeaderFooter(vSlide, visitHeading, phaseSubtitle);

          const buildProcedureSummary = (s: TreatmentSession) =>
            [
              `${phaseSubtitle}  ·  ${s.date}`,
              `\n• ${t('القوس العلوي (Upper arch):', 'Upper arch:')} ${s.archwireUpper || '—'}`,
              `• ${t('القوس السفلي (Lower arch):', 'Lower arch:')} ${s.archwireLower || '—'}`,
              s.alignerStage ? `• ${t('مرحلة القالب:', 'Aligner:')} ${s.alignerStage}` : '',
              `\n• ${t('الإجراءات المنفذة:', 'Procedures:')}\n  ${s.proceduresDone || '—'}`,
              s.activationDetails ? `• ${t('التنشيط:', 'Activation:')} ${s.activationDetails}` : '',
              s.elasticsInstructed ? `• ${t('المطاطات:', 'Elastics:')} ${s.elasticsInstructed}` : '',
              s.auxiliariesUsed?.length ? `• ${t('مساعدات:', 'Auxiliaries:')} ${s.auxiliariesUsed.join(', ')}` : '',
              !excludeInternalNotes && s.progressNotes ? `• ${t('ملاحظات:', 'Notes:')} ${s.progressNotes}` : '',
              s.nextVisitPlan ? `• ${t('القادم:', 'Next:')} ${s.nextVisitPlan}` : '',
            ]
              .filter(Boolean)
              .join('\n');

          // Sort/assign photos into exact conference slots: Right Buccal, Frontal, Left Buccal (Top) + Upper Occlusal, Lower Occlusal (Bottom)
          const usedIds = new Set<string>();
          const takeByView = (vt: string): MediaRecord | undefined => {
            const found = rawVisitPhotos.find((m) => m.viewType === vt && !usedIds.has(m.id));
            if (found) usedIds.add(found.id);
            return found;
          };
          const pRight = takeByView('intraoral_right');
          const pFront = takeByView('intraoral_frontal') || takeByView('extraoral_smile');
          const pLeft = takeByView('intraoral_left');
          const pUpper = takeByView('intraoral_upper');
          const pLower = takeByView('intraoral_lower');
          const leftovers = rawVisitPhotos.filter((m) => !usedIds.has(m.id));

          if (rawVisitPhotos.length >= 4) {
            // EXACT 5-PHOTO ACADEMIC CONFERENCE LAYOUT (matching PDF Slides 25–42!)
            const slotTop1 = pRight || leftovers.shift();
            const slotTop2 = pFront || leftovers.shift();
            const slotTop3 = pLeft || leftovers.shift();
            const slotBotLeft = pUpper || leftovers.shift();
            const slotBotRight = pLower || leftovers.shift();

            const getCap = (m: MediaRecord | undefined, defAr: string, defEn: string) =>
              m && VIEW_TYPE_LABELS[m.viewType]
                ? isAr
                  ? VIEW_TYPE_LABELS[m.viewType].ar
                  : VIEW_TYPE_LABELS[m.viewType].en
                : t(defAr, defEn);

            // Top Row: 3 Intraoral Photos (Right | Frontal | Left)
            await addPhotoBox(vSlide, slotTop1, getCap(slotTop1, 'الجانب الأيمن', 'Right Buccal'), { x: 0.45, y: 0.94, w: 3.98, h: 2.86 });
            await addPhotoBox(vSlide, slotTop2, getCap(slotTop2, 'الأمامي', 'Frontal Occlusion'), { x: 4.67, y: 0.94, w: 3.98, h: 2.86 });
            await addPhotoBox(vSlide, slotTop3, getCap(slotTop3, 'الجانب الأيسر', 'Left Buccal'), { x: 8.89, y: 0.94, w: 3.98, h: 2.86 });

            // Bottom-Left: Upper Occlusal
            if (slotBotLeft) {
              await addPhotoBox(vSlide, slotBotLeft, getCap(slotBotLeft, 'القوس العلوي', 'Upper Occlusal'), { x: 0.45, y: 3.96, w: 3.72, h: 3.04 });
            }

            // Bottom-Center: Clinical Procedure & Archwire Card (Right between Upper & Lower Occlusal, just like the PDF!)
            const centerX = slotBotLeft ? 4.32 : 0.45;
            const centerW = slotBotLeft && slotBotRight ? 4.69 : slotBotLeft || slotBotRight ? 8.56 : 12.43;
            vSlide.addShape(pptx.ShapeType.rect, {
              x: centerX,
              y: 3.96,
              w: centerW,
              h: 3.04,
              fill: { color: C.white },
              line: { color: C.teal, width: 1.4 },
            });
            vSlide.addText(buildProcedureSummary(ses), {
              x: centerX + 0.16,
              y: 4.04,
              w: centerW - 0.32,
              h: 2.88,
              fontSize: 9.1,
              color: C.slate900,
              fontFace: FONT,
              valign: 'top',
              align: isAr ? 'right' : 'left',
            });

            // Bottom-Right: Lower Occlusal
            if (slotBotRight) {
              await addPhotoBox(vSlide, slotBotRight, getCap(slotBotRight, 'القوس السفلي', 'Lower Occlusal'), { x: 9.16, y: 3.96, w: 3.72, h: 3.04 });
            }
          } else {
            // Clean Split Layout for 0–3 Session Photos
            vSlide.addShape(pptx.ShapeType.rect, {
              x: 0.45,
              y: 0.96,
              w: rawVisitPhotos.length === 0 ? 12.43 : 4.35,
              h: 5.98,
              fill: { color: C.white },
              line: { color: C.teal, width: 1.4 },
            });
            vSlide.addText(buildProcedureSummary(ses), {
              x: 0.65,
              y: 1.12,
              w: rawVisitPhotos.length === 0 ? 12.0 : 3.95,
              h: 5.65,
              fontSize: 10.2,
              color: C.slate900,
              fontFace: FONT,
              valign: 'top',
              align: isAr ? 'right' : 'left',
            });

            if (rawVisitPhotos.length === 1) {
              const m = rawVisitPhotos[0];
              const lbl = VIEW_TYPE_LABELS[m.viewType] ? (isAr ? VIEW_TYPE_LABELS[m.viewType].ar : VIEW_TYPE_LABELS[m.viewType].en) : m.title;
              await addPhotoBox(vSlide, m, lbl, { x: 5.0, y: 0.96, w: 7.88, h: 5.98 });
            } else if (rawVisitPhotos.length === 2) {
              for (let pi = 0; pi < 2; pi++) {
                const m = rawVisitPhotos[pi];
                const lbl = VIEW_TYPE_LABELS[m.viewType] ? (isAr ? VIEW_TYPE_LABELS[m.viewType].ar : VIEW_TYPE_LABELS[m.viewType].en) : m.title;
                await addPhotoBox(vSlide, m, lbl, { x: 5.0 + pi * 4.0, y: 1.25, w: 3.88, h: 5.3 });
              }
            } else if (rawVisitPhotos.length === 3) {
              for (let pi = 0; pi < 2; pi++) {
                const m = rawVisitPhotos[pi];
                const lbl = VIEW_TYPE_LABELS[m.viewType] ? (isAr ? VIEW_TYPE_LABELS[m.viewType].ar : VIEW_TYPE_LABELS[m.viewType].en) : m.title;
                await addPhotoBox(vSlide, m, lbl, { x: 5.0 + pi * 4.0, y: 0.96, w: 3.88, h: 2.9 });
              }
              const m3 = rawVisitPhotos[2];
              const lbl3 = VIEW_TYPE_LABELS[m3.viewType] ? (isAr ? VIEW_TYPE_LABELS[m3.viewType].ar : VIEW_TYPE_LABELS[m3.viewType].en) : m3.title;
              await addPhotoBox(vSlide, m3, lbl3, { x: 6.95, y: 4.02, w: 4.0, h: 2.92 });
            }
          }
        }
      }
    }

    // ── 16. OUTCOMES, RETENTION PROTOCOL & CLOSING ("THANK YOU" — PDF Slide 43) ──
    if (cfg.id === 'retention_closing') {
      const slide = pptx.addSlide();
      addHeaderFooter(
        slide,
        t('بروتوكول التثبيت والنتائج النهائية وجدول المتابعة', 'Treatment Outcomes, Retention Protocol & Follow-Up'),
        t('التثبيت والنتائج النهائية', 'OUTCOMES & RETENTION'),
      );

      const ret = patient.retention;
      const retRows: PptxGenJS.TableRow[] = [
        [
          tc(t('بند التثبيت والنتائج', 'Retention & Outcome Parameter'), { bold: true, fill: { color: C.navy }, color: C.white }),
          tc(t('التفاصيل المعتمدة', 'Approved Protocol / Record'), { bold: true, fill: { color: C.navy }, color: C.white }),
        ],
        trRow(t('تاريخ إزالة الأجهزة (Debond Date)', 'Debonding Date'), ret.debondDate || '—'),
        trRow(t('المثبت العلوي (Upper Retainer)', 'Maxillary Retainer'), ret.upperRetainerType || '—'),
        trRow(t('المثبت السفلي (Lower Retainer)', 'Mandibular Retainer'), ret.lowerRetainerType || '—'),
        trRow(t('تاريخ التسليم وبروتوكول الارتداء', 'Delivery Date & Wear Protocol'), `${ret.deliveryDate || '—'}  |  ${ret.wearProtocol || '—'}`),
        trRow(t('النتائج النهائية مقارنة بالأهداف', 'Final Outcomes vs. Objectives'), ret.finalOutcomeVsGoals || t('قيد المتابعة نحو تحقيق كافة الأهداف المخططة', 'Active progress toward planned clinical objectives')),
      ];

      if (!excludeInternalNotes && ret.postTreatmentChanges?.trim()) {
        retRows.push(trRow(t('ملاحظات الاستقرار ما بعد العلاج', 'Post-Treatment Stability Notes'), ret.postTreatmentChanges));
      }

      slide.addTable(retRows, {
        x: 0.45,
        y: 0.98,
        w: 12.43,
        colW: [3.6, 8.83],
        fontSize: 10.2,
        fontFace: FONT,
        color: C.slate900,
        fill: { color: C.white },
        border: { pt: 0.5, color: C.slate200 },
        valign: 'middle',
      });

      if (ret.followUpSchedule.length > 0) {
        const fuRows: PptxGenJS.TableRow[] = [
          [
            tc(t('فترة المتابعة', 'Follow-Up Interval'), { bold: true, fill: { color: C.teal }, color: C.white }),
            tc(t('التاريخ المستحق', 'Due Date'), { bold: true, align: 'center', fill: { color: C.teal }, color: C.white }),
            tc(t('الحالة', 'Status'), { bold: true, align: 'center', fill: { color: C.teal }, color: C.white }),
            tc(t('ملاحظات الفحص', 'Notes'), { bold: true, fill: { color: C.teal }, color: C.white }),
          ],
          ...ret.followUpSchedule.slice(0, 4).map((fu) =>
            trRow(fu.intervalLabel, fu.dueDate, fu.status, excludeInternalNotes ? '—' : fu.notes || '—'),
          ),
        ];
        slide.addTable(fuRows, {
          x: 0.45,
          y: 4.75,
          w: 12.43,
          colW: [3.0, 2.0, 1.8, 5.63],
          fontSize: 9.6,
          fontFace: FONT,
          color: C.slate900,
          fill: { color: C.white },
          border: { pt: 0.5, color: C.slate200 },
        });
      }

      // Closing Conference Slide (matching PDF Slide 43)
      slideCounter++;
      const closing = pptx.addSlide();
      closing.background = { color: C.navy };
      closing.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 13.333, h: 0.2, fill: { color: C.orange } });
      closing.addShape(pptx.ShapeType.rect, { x: 0, y: 7.3, w: 13.333, h: 0.2, fill: { color: C.teal } });

      closing.addText(
        t('شكراً لحسن استماعكم', 'THANK YOU FOR LISTENING'),
        {
          x: 0.8,
          y: 2.3,
          w: 11.73,
          h: 1.0,
          fontSize: 38,
          bold: true,
          color: C.white,
          fontFace: FONT,
          align: 'center',
        },
      );
      closing.addText(
        `${clinicTitle}\n${patient.assignedDoctor}  ·  ${patient.caseNumber}`,
        {
          x: 0.8,
          y: 3.6,
          w: 11.73,
          h: 1.0,
          fontSize: 15,
          color: C.tealLight,
          fontFace: FONT,
          align: 'center',
        },
      );
    }
  }

  const langTag = isAr ? 'ar' : 'en';
  const statusTag = finality.isOfficialFinal ? 'final' : 'draft';
  const filename = `${patient.caseNumber}${anonymize ? '_anonymized' : ''}_${statusTag}_case_presentation_${langTag}.pptx`;
  return { pptx, filename, finality };
}

export async function exportCaseToPowerPoint(options: CasePresentationExportOptions) {
  const { pptx, filename } = await buildCasePresentationPptx(options);
  await pptx.writeFile({ fileName: filename });
}

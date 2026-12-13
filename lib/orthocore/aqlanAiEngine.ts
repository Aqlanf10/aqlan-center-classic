import type { PatientCase } from "./types";

export interface ScientificReferenceItem {
  id: string;
  category: 'cephalometrics' | 'cast_bolton' | 'mixed_dentition' | 'biomechanics' | 'retention' | 'diagnostics';
  titleEn: string;
  titleAr: string;
  authors: string;
  year: number;
  source: string;
  urlOrDoi: string;
  summaryAr: string;
  summaryEn: string;
  clinicalIndicationsAr: string;
}

export const ORTHO_SCIENTIFIC_LIBRARY: readonly ScientificReferenceItem[] = [
  {
    id: 'ref-proffit-7',
    category: 'diagnostics',
    titleEn: 'Contemporary Orthodontics (7th Edition)',
    titleAr: 'تقويم الأسنان المعاصر — الطبعة السابعة',
    authors: 'Proffit WR, Fields HW, Larson BE, Sarver DM',
    year: 2024,
    source: 'Elsevier — Contemporary Orthodontics, 7th Ed.',
    urlOrDoi: 'https://www.elsevier.com/books/contemporary-orthodontics/proffit',
    summaryAr: 'المرجع التأسيسي المعتمد لتسلسل التشخيص القائم على قائمة المشكلات، الفحص الوجهي والسريري، السيفالومتري، تحليل المساحة، والميكانيكا الحيوية.',
    summaryEn: 'Foundational reference for problem-oriented diagnosis, facial/clinical exam, cephalometrics, space analysis, and biomechanics.',
    clinicalIndicationsAr: 'مرجع شامل لجميع مراحل التشخيص وتخطيط العلاج والمتابعة والتثبيت.',
  },
  {
    id: 'ref-steiner-1953',
    category: 'cephalometrics',
    titleEn: 'Cephalometrics for You and Me',
    titleAr: 'التحليل السيفالومتري لستاينر (SNA, SNB, ANB, GoGn-SN)',
    authors: 'Steiner CC',
    year: 1953,
    source: 'American Journal of Orthodontics, 39(10):729–755',
    urlOrDoi: 'https://doi.org/10.1016/0002-9416(53)90082-7',
    summaryAr: 'يحدد العلاقة السهمية للفكين نسبةً لقاعدة القحف (SNA=82°±2، SNB=80°±2، ANB=2°±2) وميول القواطع والزاوية الفكية القحفية.',
    summaryEn: 'Defines sagittal jaw relationships relative to cranial base (SNA 82°±2, SNB 80°±2, ANB 2°±2) and incisor/mandibular plane relationships.',
    clinicalIndicationsAr: 'يُستطب بعد معايرة الصورة السيفالومترية وتحديد المعالم التشريحية بدقة (24 معلمًا فأكثر).',
  },
  {
    id: 'ref-tweed-1954',
    category: 'cephalometrics',
    titleEn: 'The Frankfort-Mandibular Incisor Angle (FMIA) in Orthodontic Diagnosis',
    titleAr: 'مثلث تويد التشخيصي (FMA, IMPA, FMIA)',
    authors: 'Tweed CH',
    year: 1954,
    source: 'The Angle Orthodontist, 24(3):121–169',
    urlOrDoi: 'https://doi.org/10.1043/0003-3219(1954)024<0121:TFIAIO>2.0.CO;2',
    summaryAr: 'يربط الزاوية الفكية الفرانكفورتية (FMA=25°) وزاوية القاطع السفلي (IMPA=90°) وFMIA=65° لتقييم ثبات القاطع السفلي والحاجة للقلع.',
    summaryEn: 'Relates FMA (25°), IMPA (90°), and FMIA (65°) to evaluate lower incisor stability and extraction need.',
    clinicalIndicationsAr: 'تقييم النمط العمودي وثبات القواطع السفلية فوق العظم القاعدي.',
  },
  {
    id: 'ref-mcnamara-1984',
    category: 'cephalometrics',
    titleEn: 'A Method of Cephalometric Evaluation',
    titleAr: 'تحليل ماكنمارا السيفالومتري (Nasion Perpendicular, Co-A, Co-Gn, LAFH)',
    authors: 'McNamara JA Jr.',
    year: 1984,
    source: 'American Journal of Orthodontics, 86(6):449–469',
    urlOrDoi: 'https://doi.org/10.1016/S0002-9416(84)90352-X',
    summaryAr: 'تحليل خطي وزاوي دقيق يعتمد على عمود النازيون على مستوى فرانكفورت، والأطوال الفكية الفعلية Co-A وCo-Gn والارتفاع الوجهي السفلي ANS-Me.',
    summaryEn: 'Linear and angular evaluation using Nasion perpendicular to FH, effective jaw lengths (Co-A, Co-Gn), and lower anterior facial height.',
    clinicalIndicationsAr: 'يتطلب معايرة مليمترية محققة إلزاميًا لأن معظم مؤشراته خطية بالمليمتر.',
  },
  {
    id: 'ref-ricketts-1960',
    category: 'cephalometrics',
    titleEn: 'A Foundation for Cephalometric Communication',
    titleAr: 'تحليل ريكيتس والخط الجمالي E-Line',
    authors: 'Ricketts RM',
    year: 1960,
    source: 'American Journal of Orthodontics, 46(5):330–357',
    urlOrDoi: 'https://doi.org/10.1016/0002-9416(60)90047-6',
    summaryAr: 'يدرس بروز الشفة السفلى والعليا نسبةً للخط الجمالي (Pn-Pog\') والمحور الوجهي وزاوية المستوى الفكي لتخطيط الجمال الوجهي.',
    summaryEn: 'Evaluates lip prominence to the esthetic E-plane (Pn-Pog\'), facial axis, and mandibular plane for soft-tissue planning.',
    clinicalIndicationsAr: 'تحليل توازن الأنسجة الرخوة الجانبية وتقييم التحدب الوجهي.',
  },
  {
    id: 'ref-jarabak-1972',
    category: 'cephalometrics',
    titleEn: 'Technique and Treatment with Light-Wire Edgewise Appliances (Jarabak Ratio)',
    titleAr: 'تحليل بيورك-جاراباك ونسبة الارتفاع الخلفي إلى الأمامي',
    authors: 'Jarabak JR, Fizzell JA',
    year: 1972,
    source: 'Mosby — Light-Wire Edgewise Appliances (2nd Ed.)',
    urlOrDoi: 'https://pubmed.ncbi.nlm.nih.gov/?term=Jarabak+cephalometric+ratio+orthodontics',
    summaryAr: 'يحسب مجموع زوايا السرجية والمفصلية والفكية (396°±6) ونسبة الارتفاع الخلفي إلى الأمامي (S-Go / N-Me = 62%–65%) لتحديد اتجاه النمو.',
    summaryEn: 'Computes Saddle + Articular + Gonial angle sum (396°±6) and posterior-to-anterior facial height ratio (62%–65%) for growth direction.',
    clinicalIndicationsAr: 'تقييم اتجاه نمو الفك السفلي لدى المرضى في مرحلة النمو وتحديد حالات الدوران مع أو عكس عقارب الساعة.',
  },
  {
    id: 'ref-bolton-1958',
    category: 'cast_bolton',
    titleEn: 'Disharmony in Tooth Size and its Relation to the Analysis and Treatment of Malocclusion',
    titleAr: 'تحليل بولتون لتناسب أحجام الأسنان (الأمامي 77.2% والكلي 91.3%)',
    authors: 'Bolton WA',
    year: 1958,
    source: 'The Angle Orthodontist, 28(3):113–130',
    urlOrDoi: 'https://doi.org/10.1043/0003-3219(1958)028<0113:DITSAI>2.0.CO;2',
    summaryAr: 'يقارن مجموع عروض الأسنان السفلية إلى العلوية (الأمامية 6: 77.2%±1.65؛ الكلية 12: 91.3%±1.91) لاكتشاف زيادة أو نقص عرض الأسنان.',
    summaryEn: 'Compares mandibular-to-maxillary mesiodistal tooth width sums (Anterior 6: 77.2%±1.65; Overall 12: 91.3%±1.91).',
    clinicalIndicationsAr: 'يُستطب في الإطباق الدائم المكتمل لتحديد الحاجة لـ IPR أو التجميل أو تعديل التشابك الأمامي.',
  },
  {
    id: 'ref-tanaka-johnston-1974',
    category: 'mixed_dentition',
    titleEn: 'The Prediction of the Size of Unerupted Canines and Premolars in a Contemporary Orthodontic Population',
    titleAr: 'معادلة تاناكا وجونستون للإطباق المختلط',
    authors: 'Tanaka MM, Johnston LE',
    year: 1974,
    source: 'Journal of the American Dental Association (JADA), 88(4):798–801',
    urlOrDoi: 'https://doi.org/10.14219/jada.archive.1974.0158',
    summaryAr: 'تتنبأ بعرض الناب والضاحكين غير البازغين من نصف مجموع القواطع السفلية الدائمة + 10.5 ملم للسفلي و+ 11.0 ملم للعلوي لكل ربع.',
    summaryEn: 'Predicts unerupted canine and premolar width per quadrant as (sum of 4 lower incisors / 2) + 10.5 mm (lower) or + 11.0 mm (upper).',
    clinicalIndicationsAr: 'يُستطب في الإطباق المختلط عند بزوغ القواطع السفلية الدائمة والأرحاء الأولى الدائمة.',
  },
  {
    id: 'ref-moyers-1988',
    category: 'mixed_dentition',
    titleEn: 'Handbook of Orthodontics — Moyers Probability Tables (75th Percentile)',
    titleAr: 'جداول مويرز الاحتمالية للإطباق المختلط (المئيني 75%)',
    authors: 'Moyers RE',
    year: 1988,
    source: 'Year Book Medical Publishers — Handbook of Orthodontics (4th Ed.)',
    urlOrDoi: 'https://pubmed.ncbi.nlm.nih.gov/?term=Moyers+mixed+dentition+analysis',
    summaryAr: 'جداول احتمالية للتنبؤ بعرض الناب والضواحك الدائمة في الفكين اعتمادًا على مجموع القواطع السفلية الدائمة مع المعيار الإكلينيكي عند 75%.',
    summaryEn: 'Probability tables predicting unerupted canine/premolar widths from lower incisor sum, standardly applied at the 75th percentile.',
    clinicalIndicationsAr: 'تقدير الحاجة لحافظ المسافة أو الاستخراج المتسلسل في مرحلة الإطباق المختلط.',
  },
  {
    id: 'ref-nance-1947',
    category: 'mixed_dentition',
    titleEn: 'The Limitations of Orthodontic Treatment — Mixed Dentition & Leeway Space',
    titleAr: 'تحليل نانس ومسافة الفائض (Leeway Space of Nance)',
    authors: 'Nance HN',
    year: 1947,
    source: 'American Journal of Orthodontics and Oral Surgery, 33(4):177–223',
    urlOrDoi: 'https://doi.org/10.1016/0096-6347(47)90051-3',
    summaryAr: 'يحدد الفرق بين مجموع عروض الأنياب والأرحاء اللبنية ونظائرها الدائمة (~0.9 ملم لكل ربع علوي و~1.7 ملم لكل ربع سفلي).',
    summaryEn: 'Defines leeway space between primary canines/molars and permanent successors (~0.9 mm/quadrant upper, ~1.7 mm/quadrant lower).',
    clinicalIndicationsAr: 'إدارة المسافة والحفاظ على القوس السفلي (LLHA) في الإطباق المختلط المتأخر.',
  },
  {
    id: 'ref-ashley-howe-1947',
    category: 'cast_bolton',
    titleEn: 'More Light on the Extraction Question — Premolar Basal Arch Width (Ashley-Howe)',
    titleAr: 'تحليل آشلي-هاو لعرض العظم القاعدي عند الضواحك (PMBAW / TTM)',
    authors: 'Howes AE',
    year: 1947,
    source: 'American Journal of Orthodontics and Oral Surgery, 33(8):499–533',
    urlOrDoi: 'https://doi.org/10.1016/0096-6347(47)90211-1',
    summaryAr: 'يقارن عرض القاعدة القمية عند الضواحك الأولى إلى مجموع عرض 12 سنًا (≥44% كافٍ دون قلع، 37%–44% حدي، <37% نقص قاعدي واضح).',
    summaryEn: 'Compares premolar basal arch width to 12-tooth material sum (≥44% non-extraction favorable, 37–44% borderline, <37% basal deficiency).',
    clinicalIndicationsAr: 'يُستخدم كمؤشر إضافي لتقييم كفاية العظم القاعدي في الإطباق الدائم ولا يُغني عن التقييم السريري الكامل.',
  },
  {
    id: 'ref-pont-1909',
    category: 'cast_bolton',
    titleEn: 'Der Zahn-Index in der Orthodontie (Pont Index — Historical & Contextual Reference)',
    titleAr: 'مؤشر بونت لعرض القوس عند الضواحك والأرحاء (مرجع سياقي حذر)',
    authors: 'Pont A',
    year: 1909,
    source: 'Zeitschrift für Zahnärztliche Orthopädie, 3:306–321',
    urlOrDoi: 'https://pubmed.ncbi.nlm.nih.gov/?term=Pont+index+orthodontics+validity',
    summaryAr: 'يحسب العرض المتوقع عند الضواحك (SI×100/80) والأرحاء (SI×100/64) مع ملاحظة علمية أن الأدلة الحديثة تؤكد عدم اعتماده كهدف توسعي منفرد.',
    summaryEn: 'Estimates premolar (SI×100/80) and molar (SI×100/64) arch widths; modern evidence cautions against using it as a standalone expansion target.',
    clinicalIndicationsAr: 'للمقارنة الوصفية فقط وفق التحفظات العلمية الحديثة حول الفروق العرقية والفردية.',
  },
  {
    id: 'ref-little-retention',
    category: 'retention',
    titleEn: 'Stability and Relapse of Mandibular Anterior Alignment',
    titleAr: 'الثبات والانتكاس بعد التقويم وبروتوكولات التثبيت طويل الأمد',
    authors: 'Little RM, Riedel RA, Artun J',
    year: 1988,
    source: 'American Journal of Orthodontics and Dentofacial Orthopedics, 93(5):423–428',
    urlOrDoi: 'https://doi.org/10.1016/0889-5406(88)90102-3',
    summaryAr: 'يوضح حتمية التغيرات التقدمية في رصف القواطع السفلية بعد التقويم وضرورة التثبيت طويل الأمد والمتابعة الدورية للمثبتات الثابتة والمتحركة.',
    summaryEn: 'Demonstrates long-term mandibular incisor crowding relapse risk and the need for sustained retention protocols and periodic follow-ups.',
    clinicalIndicationsAr: 'تخطيط مرحلة التثبيت، اختيار المثبت اللساني والشفاف، وجدولة زيارات المتابعة.',
  },
];

export interface LocalCompletenessReport {
  scorePct: number;
  approvedCounts: {
    examApproved: boolean;
    approvedAnalyses: number;
    unapprovedAnalyses: number;
    diagnosisApproved: boolean;
    planApproved: boolean;
    approvedSessions: number;
    draftSessions: number;
    photosCount: number;
    calibratedMediaCount: number;
  };
  missingItemsAr: string[];
  missingItemsEn: string[];
  approvedSummaryAr: string[];
  approvedSummaryEn: string[];
}

export function buildLocalCompletenessAudit(
  patient: PatientCase,
  canReadClinical: boolean,
  requiredViewsT0: string[],
): LocalCompletenessReport {
  if (!canReadClinical) {
    return {
      scorePct: 0,
      approvedCounts: {
        examApproved: false,
        approvedAnalyses: 0,
        unapprovedAnalyses: 0,
        diagnosisApproved: false,
        planApproved: false,
        approvedSessions: 0,
        draftSessions: 0,
        photosCount: 0,
        calibratedMediaCount: 0,
      },
      missingItemsAr: ['لا تملك صلاحية قراءة السجل السريري لهذه الحالة (ortho.data.read).'],
      missingItemsEn: ['You do not have permission to read clinical records for this case (ortho.data.read).'],
      approvedSummaryAr: [],
      approvedSummaryEn: [],
    };
  }

  const missingAr: string[] = [];
  const missingEn: string[] = [];
  const summaryAr: string[] = [];
  const summaryEn: string[] = [];
  let points = 0;
  const totalChecks = 8;

  if (patient.consents.treatmentConsent && patient.consents.photoClinicalConsent) {
    points += 1;
    summaryAr.push('الموافقات السريرية وموافقة التصوير الطبي موثّقة.');
    summaryEn.push('Treatment and clinical photography consents are documented.');
  } else {
    missingAr.push('موافقة العلاج أو موافقة التصوير السريري غير مكتملة.');
    missingEn.push('Treatment consent or clinical photography consent is incomplete.');
  }

  if (patient.questionnaire.medicalHistory.status === 'recorded') {
    points += 1;
  } else {
    missingAr.push('التاريخ الطبي في الاستبيان غير موثّق بالكامل.');
    missingEn.push('Medical history questionnaire is not fully recorded.');
  }

  const examApproved = Boolean(patient.clinicalExam.approvedBy);
  if (examApproved) {
    points += 1;
    summaryAr.push(`الفحص السريري معتمد بواسطة ${patient.clinicalExam.approvedBy}.`);
    summaryEn.push(`Clinical exam approved by ${patient.clinicalExam.approvedBy}.`);
  } else {
    missingAr.push('الفحص السريري خارج وداخل الفم لم يُعتمد بعد من الطبيب.');
    missingEn.push('Extraoral & intraoral clinical examination is not yet clinician-approved.');
  }

  const t0Views = new Set(patient.media.filter((m) => m.stage === 'T0').map((m) => m.viewType));
  const missingViews = requiredViewsT0.filter((v) => !t0Views.has(v));
  if (missingViews.length === 0) {
    points += 1;
    summaryAr.push(`جميع سجلات البداية المطلوبة (T0) مكتملة (${patient.media.length} ملف).`);
    summaryEn.push(`All required baseline T0 views are present (${patient.media.length} files).`);
  } else {
    missingAr.push(`ينقص ${missingViews.length} لقطة/أشعة من سجلات البداية (T0): ${missingViews.slice(0, 4).join('، ')}${missingViews.length > 4 ? '…' : ''}`);
    missingEn.push(`Missing ${missingViews.length} required T0 views: ${missingViews.slice(0, 4).join(', ')}${missingViews.length > 4 ? '…' : ''}`);
  }

  const approvedAnalyses = patient.analyses.filter((a) => Boolean(a.approvedBy));
  const unapprovedAnalyses = patient.analyses.filter((a) => !a.approvedBy);
  if (approvedAnalyses.length > 0) {
    points += 1;
    summaryAr.push(`يوجد ${approvedAnalyses.length} تحليل/قياس معتمد رسميًا.`);
    summaryEn.push(`${approvedAnalyses.length} officially approved analysis/measurement set(s).`);
  } else {
    missingAr.push('لا يوجد أي تحليل سيفالومتري أو قياس نماذج معتمد رسميًا حتى الآن.');
    missingEn.push('No approved cephalometric or cast measurement analysis exists yet.');
  }
  if (unapprovedAnalyses.length > 0) {
    missingAr.push(`يوجد ${unapprovedAnalyses.length} تحليل في حالة مسودة بانتظار المراجعة والاعتماد.`);
    missingEn.push(`${unapprovedAnalyses.length} draft analysis record(s) awaiting clinician approval.`);
  }

  const diagnosisApproved = Boolean(patient.diagnosis.approvedBy);
  if (diagnosisApproved) {
    points += 1;
    summaryAr.push(`التشخيص المعتمد: ${patient.diagnosis.skeletalClass || '—'} | ${patient.diagnosis.dentalClass || '—'} (${patient.diagnosis.approvedBy}).`);
    summaryEn.push(`Approved diagnosis: ${patient.diagnosis.skeletalClass || '—'} | ${patient.diagnosis.dentalClass || '—'} (${patient.diagnosis.approvedBy}).`);
  } else {
    missingAr.push('التشخيص النهائي لم يُعتمد بعد ولن يُصدَّر كتشخيص نهائي.');
    missingEn.push('Final diagnosis is not approved yet and will be excluded from final exports.');
  }

  const planApproved = Boolean(patient.treatmentPlan.approvedBy);
  if (planApproved) {
    points += 1;
    summaryAr.push(`خطة العلاج معتمدة (${patient.treatmentPlan.goals.length} هدف علاجي، ${patient.treatmentPlan.estimatedDurationMonths ?? '—'} شهرًا).`);
    summaryEn.push(`Treatment plan approved (${patient.treatmentPlan.goals.length} goals, est. ${patient.treatmentPlan.estimatedDurationMonths ?? '—'} months).`);
  } else {
    missingAr.push('أهداف وخطة العلاج لم تُعتمد بعد.');
    missingEn.push('Treatment goals and plan are not yet approved.');
  }

  const approvedSessions = patient.sessions.filter((s) => s.status === 'approved');
  const draftSessions = patient.sessions.filter((s) => s.status !== 'approved');
  if (approvedSessions.length > 0) {
    points += 1;
    summaryAr.push(`تم توثيق واعتماد ${approvedSessions.length} جلسة شدّة.`);
    summaryEn.push(`${approvedSessions.length} adjustment session(s) documented and approved.`);
  } else if (patient.sessions.length > 0) {
    missingAr.push(`توجد ${draftSessions.length} جلسة شدّة غير معتمدة بعد.`);
    missingEn.push(`${draftSessions.length} adjustment session(s) are still draft.`);
  }

  return {
    scorePct: Math.round((points / totalChecks) * 100),
    approvedCounts: {
      examApproved,
      approvedAnalyses: approvedAnalyses.length,
      unapprovedAnalyses: unapprovedAnalyses.length,
      diagnosisApproved,
      planApproved,
      approvedSessions: approvedSessions.length,
      draftSessions: draftSessions.length,
      photosCount: patient.media.length,
      calibratedMediaCount: patient.media.filter((m) => m.calibration.isCalibrated).length,
    },
    missingItemsAr: missingAr,
    missingItemsEn: missingEn,
    approvedSummaryAr: summaryAr,
    approvedSummaryEn: summaryEn,
  };
}

export interface LocalTemplateItem {
  id: string;
  category: 'report' | 'presentation' | 'admin_protocol';
  titleAr: string;
  titleEn: string;
  bodyAr: string;
  bodyEn: string;
}

export const AQLAN_LOCAL_TEMPLATES: readonly LocalTemplateItem[] = [
  {
    id: 'tpl-case-pres-outline',
    category: 'presentation',
    titleAr: 'هيكل Case Presentation أكاديمي موحّد (10 شرائح)',
    titleEn: 'Standard Academic Case Presentation Outline (10 Slides)',
    bodyAr: [
      '1. الغلاف ورمز الحالة والبيانات الديموغرافية المصرّح بها.',
      '2. الشكوى الرئيسية والتاريخ الطبي والأسناني.',
      '3. الفحص خارج الفم وتحليل الصور الوجهية (T0).',
      '4. الفحص داخل الفم ومخطط FDI (T0).',
      '5. الصور الشعاعية المعتمدة (OPG / Lateral Ceph).',
      '6. التحليل السيفالومتري المعاير والمعتمد (24+ معلم).',
      '7. تحليل النماذج والأسنان (Bolton / Mixed Dentition).',
      '8. قائمة المشكلات والتشخيص المعتمد.',
      '9. أهداف وخطة العلاج والميكانيكا.',
      '10. تقدم الجلسات ومقارنة قبل/بعد وخطة التثبيت.',
    ].join('\n'),
    bodyEn: [
      '1. Cover, Case Code & Authorized Demographics.',
      '2. Chief Complaint, Medical & Dental History.',
      '3. Extraoral Exam & Facial Photography (T0).',
      '4. Intraoral Exam & FDI Tooth Chart (T0).',
      '5. Approved Radiographs (OPG / Lateral Ceph).',
      '6. Calibrated & Approved Cephalometric Analysis (24+ landmarks).',
      '7. Cast / Dental Model Analysis (Bolton / Mixed Dentition).',
      '8. Problem List & Approved Diagnosis.',
      '9. Treatment Objectives, Plan & Biomechanics.',
      '10. Adjustment Progress, Before/After Comparison & Retention.',
    ].join('\n'),
  },
  {
    id: 'tpl-post-adjustment-guide',
    category: 'report',
    titleAr: 'قالب تعليمات ما بعد الشدّة اليومية للمريض',
    titleEn: 'Post-Adjustment Patient Care Instructions Template',
    bodyAr: [
      '• من الطبيعي الشعور بشد خفيف أو حساسية عند المضغ خلال 48–72 ساعة بعد الشدّة.',
      '• يُنصح بتناول أطعمة لينة وتجنب الأطعمة القاسية أو اللزجة لحماية الحاصرات والأسلاك.',
      '• الالتزام بتفريش الأسنان بعد كل وجبة واستخدام الفرشاة بين السنية وغسول الفلورايد.',
      '• الالتزام بساعات ارتداء المطاط بين الفكين حسب وصف الطبيب يوميًا.',
      '• عند انفكاك حاصرة أو بروز طرف سلك، استخدم الشمع التقويمي وتواصل مع العيادة فورًا.',
    ].join('\n'),
    bodyEn: [
      '• Mild tightness or chewing sensitivity is normal for 48–72 hours after adjustment.',
      '• Stick to soft foods and avoid hard/sticky snacks to prevent bracket breakages.',
      '• Brush thoroughly after every meal using interdental brushes and fluoride rinse.',
      '• Wear intermaxillary elastics strictly for the prescribed hours daily.',
      '• If a bracket loosens or wire pokes, apply orthodontic wax and contact the clinic.',
    ].join('\n'),
  },
  {
    id: 'tpl-photo-protocol',
    category: 'admin_protocol',
    titleAr: 'بروتوكول التوثيق الفوتوغرافي القياسي في شاشة الشدّات',
    titleEn: 'Standard Chairside Adjustment Photography Protocol',
    bodyAr: [
      '1. قبل الإجراء: لقطة أمامية داخل الفم + أي مشكلة طارئة (انفكاك حاصرة/انحراف سلك).',
      '2. أثناء الإجراء (عند الحاجة): توثيق تركيب TAD أو النوابض أو رافعات العضة.',
      '3. بعد الإجراء: لقطة أمامية وجانبية يمين/يسار وإطباقية علوية/سفلية بعد تثبيت السلك الجديد.',
      '4. التحقق من وضوح التركيز وتسمية الزاوية وربط الصورة مباشرة بالشدّة الحالية.',
    ].join('\n'),
    bodyEn: [
      '1. Before procedure: intraoral frontal + any breakage or emergency issue.',
      '2. During procedure (if needed): document TAD placement, coils, or bite turbos.',
      '3. After procedure: frontal, right/left buccal, and upper/lower occlusal after wire ligation.',
      '4. Verify focus, assign exact view label, and attach directly to the current adjustment session.',
    ].join('\n'),
  },
];

export function buildDeterministicEduCaseCode(seed: string): string {
  const clean = (seed || 'case').trim();
  let hash = 2166136261;
  for (let i = 0; i < clean.length; i++) {
    hash ^= clean.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const num = (Math.abs(hash) % 9000) + 1000;
  return `EDU-${num}`;
}

function isExtraoralPhotoView(viewType: string): boolean {
  const normalized = (viewType || '').trim().toLowerCase();
  return normalized.startsWith('extraoral') || normalized === 'frontal_face' || normalized === 'profile_face';
}

/**
 * Complete de-identification & PHI scrubber for Educational / Anonymized exports
 * (PPTX, PDF, Print, and JSON). Replaces clinic caseNumber with deterministic EDU-XXXX,
 * strips all patient/guardian/contact/address/DOB/nationalId/token identifiers,
 * and enforces mandatory eye/face mask metadata on all extraoral photographs.
 */
export function scrubCaseForAnonymizedExport(patient: PatientCase): {
  scrubbedPatient: PatientCase;
  anonymizedCaseCode: string;
} {
  const anonymizedCaseCode = buildDeterministicEduCaseCode(`${patient.id}:${patient.caseNumber}`);
  const scrubbedMedia = (patient.media ?? []).map((m) => {
    const needsMask = isExtraoralPhotoView(m.viewType);
    const existingEd = m.editorState ?? {
      brightness: 100,
      contrast: 100,
      rotationDeg: 0,
      tiltDeg: 0,
      crop: null,
      annotations: [],
      updatedAt: new Date().toISOString(),
    };
    return {
      ...m,
      uploadedBy: 'Clinician',
      notes: '',
      editorState: needsMask
        ? {
            ...existingEd,
            anonymizeBar: {
              enabled: true,
              yPct: existingEd.anonymizeBar?.yPct ?? 28,
              hPct: existingEd.anonymizeBar?.hPct ?? 12,
            },
          }
        : existingEd,
    };
  });

  // Redact any accidental occurrence of the raw patient name or case number inside free-text fields
  const redactTokens = [
    patient.fullName,
    patient.fullNameEn,
    patient.caseNumber,
    patient.phone,
    patient.email,
    patient.nationalId,
    patient.guardianName,
    patient.guardianPhone,
  ]
    .filter((v): v is string => Boolean(v && v.trim().length >= 3))
    .map((v) => v.trim());

  const scrubFreeText = (val: string | undefined): string => {
    if (!val) return '';
    let next = val;
    for (const tok of redactTokens) {
      next = next.split(tok).join(`[${anonymizedCaseCode}]`);
    }
    return next;
  };

  const scrubbedPatient: PatientCase = {
    ...patient,
    caseNumber: anonymizedCaseCode,
    fullName: `حالة سريرية (${anonymizedCaseCode})`,
    fullNameEn: `Clinical Case (${anonymizedCaseCode})`,
    dateOfBirth: '',
    phone: '',
    email: '',
    nationalId: '',
    address: '',
    guardianName: '',
    guardianPhone: '',
    referralSource: '',
    intakeToken: '',
    internalStaffNotes: '',
    chiefComplaintPatientWords: scrubFreeText(patient.chiefComplaintPatientWords),
    patientExpectations: scrubFreeText(patient.patientExpectations),
    diagnosis: {
      ...patient.diagnosis,
      objectiveFindingsSummary: scrubFreeText(patient.diagnosis.objectiveFindingsSummary),
      clinicalInterpretation: scrubFreeText(patient.diagnosis.clinicalInterpretation),
      missingDataNotes: '',
    },
    media: scrubbedMedia,
    customReports: [],
    timeline: [],
    financialReference: undefined,
  };

  return { scrubbedPatient, anonymizedCaseCode };
}

export function resolveOrthoNavigationHelper(
  query: string,
  allowed: {
    canViewPatients: boolean;
    canViewAppointments: boolean;
    canViewFinance: boolean;
    canManageSettings: boolean;
  },
): { labelAr: string; labelEn: string; href: string } | null {
  const q = (query || '').trim().toLowerCase();
  if (!q) return null;

  if ((/موعد|مواعيد|جدول|حجز|appointment|schedule|calendar/.test(q)) && allowed.canViewAppointments) {
    return {
      labelAr: 'فتح جدول المواعيد والحجوزات',
      labelEn: 'Open Clinic Appointments & Schedule',
      href: '/appointments',
    };
  }
  if ((/مالي|فاتور|دفعة|حساب|finance|invoice|billing/.test(q)) && allowed.canViewFinance) {
    return {
      labelAr: 'فتح الإدارة المالية والفواتير',
      labelEn: 'Open Financial Management & Invoices',
      href: '/finance',
    };
  }
  if ((/إعداد|صلاحيات|خصوصية|مزود|settings|privacy|permissions/.test(q)) && allowed.canManageSettings) {
    return {
      labelAr: 'فتح إعدادات العيادة وصلاحيات OrthoCore',
      labelEn: 'Open Clinic & OrthoCore Privacy Settings',
      href: '/settings',
    };
  }
  if ((/تقويم|متابع|شدات|ortho|followup/.test(q)) && allowed.canViewPatients) {
    return {
      labelAr: 'فتح قائمة حالات التقويم والمتابعة',
      labelEn: 'Open Orthodontic Cases & Follow-Ups',
      href: '/ortho',
    };
  }
  if ((/مريض|مرضى|ملف|patient|records/.test(q)) && allowed.canViewPatients) {
    return {
      labelAr: 'فتح سجل المرضى المصرّح به',
      labelEn: 'Open Authorized Patient Directory',
      href: '/patients',
    };
  }
  return null;
}

export function buildReportPresentationDraftHelper(
  patient: PatientCase,
  canReadClinical: boolean,
): { titleAr: string; titleEn: string; bodyAr: string; bodyEn: string } {
  if (!canReadClinical) {
    return {
      titleAr: 'مسودة غير متاحة وفق الصلاحيات الحالية',
      titleEn: 'Draft Unavailable Under Current Permissions',
      bodyAr: 'يتطلب إنشاء مسودة التقرير أو العرض التقديمي صلاحية قراءة السجل السريري (ortho.data.read).',
      bodyEn: 'Generating a report or presentation draft requires clinical read permission (ortho.data.read).',
    };
  }
  const approvedAnalyses = patient.analyses.filter((a) => Boolean(a.approvedBy));
  const approvedSessions = patient.sessions.filter((s) => s.status === 'approved');
  const diagTextAr = patient.diagnosis.approvedBy
    ? `${patient.diagnosis.skeletalClass || '—'} · ${patient.diagnosis.dentalClass || '—'} · ${patient.diagnosis.verticalPattern || '—'}`
    : 'مسودة قيد المراجعة — بانتظار اعتماد الطبيب';
  const diagTextEn = patient.diagnosis.approvedBy
    ? `${patient.diagnosis.skeletalClass || '—'} · ${patient.diagnosis.dentalClass || '—'} · ${patient.diagnosis.verticalPattern || '—'}`
    : 'Draft under review — pending clinician approval';
  const planTextAr = patient.treatmentPlan.approvedBy
    ? `${patient.treatmentPlan.goals.length} أهداف معتمدة · المدة التقديرية: ${patient.treatmentPlan.estimatedDurationMonths ?? '—'} شهرًا`
    : 'خطة العلاج ما تزال مسودة بانتظار الاعتماد';
  const planTextEn = patient.treatmentPlan.approvedBy
    ? `${patient.treatmentPlan.goals.length} approved objectives · Est. duration: ${patient.treatmentPlan.estimatedDurationMonths ?? '—'} months`
    : 'Treatment plan draft pending clinician sign-off';

  return {
    titleAr: `ملخص جاهز للتقارير وعرض الحالة (${patient.caseNumber})`,
    titleEn: `Approved Report & Presentation Outline (${patient.caseNumber})`,
    bodyAr: [
      `• رمز الحالة: ${patient.caseNumber} | الطبيب المسؤول: ${patient.assignedDoctor || '—'}`,
      `• الصور والأشعة الموثقة: ${patient.media.length} سجل (${patient.media.filter((m) => m.calibration.isCalibrated).length} معاير بالمليمتر)`,
      `• التحليلات المعتمدة: ${approvedAnalyses.length} تحليل معتمد رسميًا`,
      `• التشخيص السريري: ${diagTextAr}`,
      `• خطة العلاج: ${planTextAr}`,
      `• جلسات الشدّات المعتمدة: ${approvedSessions.length} جلسة`,
    ].join('\n'),
    bodyEn: [
      `• Case Code: ${patient.caseNumber} | Responsible Orthodontist: ${patient.assignedDoctor || '—'}`,
      `• Clinical Media: ${patient.media.length} record(s) (${patient.media.filter((m) => m.calibration.isCalibrated).length} mm-calibrated)`,
      `• Approved Analyses: ${approvedAnalyses.length} officially approved analysis set(s)`,
      `• Clinical Diagnosis: ${diagTextEn}`,
      `• Treatment Plan: ${planTextEn}`,
      `• Approved Adjustments: ${approvedSessions.length} session(s)`,
    ].join('\n'),
  };
}

/**
 * HARD SERVER-SIDE PRIVACY FIREWALL FOR EXTERNAL GEMINI CALLS.
 * External Gemini is strictly limited to general non-clinical education & clinic admin drafting.
 * It MUST block any patient identifiers, case numbers, phone numbers, national IDs,
 * patient names from the clinic DB, radiographic/photo analysis requests, or specific patient notes.
 */
export function detectClinicalPhiInPrompt(
  prompt: string,
  knownPatientIdentifiers: readonly string[] = [],
): { blocked: boolean; reasonAr: string; reasonEn: string } {
  const normalized = prompt.trim().toLowerCase();

  // 1. Check against known clinic patient names / case numbers / phones / national IDs
  for (const rawId of knownPatientIdentifiers) {
    const token = rawId.trim().toLowerCase();
    if (token.length >= 4 && normalized.includes(token)) {
      return {
        blocked: true,
        reasonAr: 'حاجز الخصوصية: تم منع الإرسال لأن النص يحتوي على اسم أو رقم حالة أو مُعرّف مريض مسجّل في العيادة.',
        reasonEn: 'Privacy Firewall: Blocked because prompt matches a clinic patient name, case number, or identifier.',
      };
    }
  }

  // 2. Check structured clinical / PII patterns (case codes, phone numbers, IDs, dates of birth, tokens, addresses, raw image data)
  const phiPatterns: Array<{ regex: RegExp; reasonAr: string; reasonEn: string }> = [
    {
      regex: /data:image\/|base64,|\/uploads\/|\/api\/documents\/|\.dcm\b|\.stl\b|\.obj\b/i,
      reasonAr: 'حاجز الخصوصية: ممنوع إرسال صور المرضى أو الأشعة أو ملفات DICOM/STL إلى أي خدمة خارجية.',
      reasonEn: 'Privacy Firewall: Sending patient images, radiographs, or DICOM/STL files externally is strictly prohibited.',
    },
    {
      regex: /\b(?:ortho|case|pt|mrn|file)[-_ ]?\d{2,}/i,
      reasonAr: 'حاجز الخصوصية: النص يحتوي على رقم ملف أو رمز حالة مريض.',
      reasonEn: 'Privacy Firewall: Prompt appears to contain a patient case number or MRN.',
    },
    {
      regex: /(?:\+?\d{1,3}[\s-]?)?(?:05\d|5\d|7\d)\d{7,8}\b|\b\d{9,14}\b/,
      reasonAr: 'حاجز الخصوصية: النص يحتوي على رقم هاتف أو رقم هوية وطنية.',
      reasonEn: 'Privacy Firewall: Prompt contains a phone number or national ID sequence.',
    },
    {
      regex: /\b(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])\b/,
      reasonAr: 'حاجز الخصوصية: النص يحتوي على تاريخ ميلاد أو تاريخ شخصي محدد.',
      reasonEn: 'Privacy Firewall: Prompt contains a specific date of birth or personal date.',
    },
    {
      regex: /\b[\w.+-]+@[\w-]+\.[a-z]{2,}\b/i,
      reasonAr: 'حاجز الخصوصية: النص يحتوي على بريد إلكتروني شخصي.',
      reasonEn: 'Privacy Firewall: Prompt contains an email address.',
    },
    {
      regex: /\bintake[-_][a-z0-9-]{6,}\b|\bbearer\s+[a-z0-9._-]{12,}/i,
      reasonAr: 'حاجز الخصوصية: النص يحتوي على رمز وصول أو رابط استمارة مريض.',
      reasonEn: 'Privacy Firewall: Prompt contains an intake token or authentication credential.',
    },
    {
      regex: /(?:المريض\s+(?:اسمه|يدعى|عمره|يسكن)|اسم\s+المريض|عنوان\s+المريض|ولي\s+أمر|تاريخ\s+ميلاد\s+المريض|ملف\s+المريض|أشعة\s+المريض|صورة\s+المريض|patient\s+(?:name|dob|address|guardian|record|x-?ray|photo|chart|history))/i,
      reasonAr: 'حاجز الخصوصية: المساعد الخارجي مقتصر على الاستفسارات العلمية العامة والإدارية غير المرتبطة بمريض محدد.',
      reasonEn: 'Privacy Firewall: External assistant is strictly restricted to general scientific/admin queries without patient-specific data.',
    },
  ];

  for (const rule of phiPatterns) {
    if (rule.regex.test(prompt)) {
      return { blocked: true, reasonAr: rule.reasonAr, reasonEn: rule.reasonEn };
    }
  }

  return { blocked: false, reasonAr: '', reasonEn: '' };
}

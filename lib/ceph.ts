/**
 * السيفالومتري — المنطق الخالص.
 *
 * تحليل الرأس القياسي هو رياضياتٌ على نقاطٍ معلومة: معالم تُوضَع على الشععة،
 * وقياسات تُحسَب منها بزوايا ومسافات. والوحدة كلها منطقٌ خالص بلا قاعدة ولا شبكة
 * — تُختبر بالأرقام المركَّبة حرفيًا، وتُستدعى من الخادم للاعتماد ومن الشاشة
 * للعرض الحي، فلا يحصل أن يظهر على الشاشة رقمٌ والقاعدة تسجّل غيره.
 *
 * **القاعدة الدستورية (ZONE_B): الذكاء الاصطناعي يقترح ولا يعتمد.** لذلك كل معلم
 * يحمل مصدره: `manual` وضعه الطبيب بيدِه، أو `suggested` اقترحه الحاسوب. والاقتراح
 * لا يصير قياسًا إلا حين يُؤكِّده الطبيب — والاعتماد النهائي للتحليل كله عملُ
 * الطبيب وحده في `completeCephAnalysis`.
 *
 * **التعريفات.** القياسات هي التعريفات الكلاسيكية المنشورة في أدبيات التقويم
 * التخصصي (Steiner، Tweed، Jarabak وغيرها) — معرفةٌ طبية عامة قديمة. وكل تعريف
 * هنا موثَّق بمتجهاته حرفيًا حتى يعرف من يقرأ الكود بعد سنةٍ أيّ زاويةٍ حُسِبت
 * ومن أيّ طرف. أما «المعدلات» فوسائلُ عيّناتٍ من مصادر مختلفة — ليست نظامًا
 * هندسيًا واحدًا يُشتقّ بعضها من بعض — فتُعرض للطبيب **مرجعًا** لا حكمًا.
 *
 * **نظام الإحداثيات:** إحداثيات الشاشة كما هي — x يتزايد نحو الأمام (الصورة
 * تواجه اليمين، العرفُ القياسي)، وy يتزايد نحو الأسفل. القياسات كلها تعمل
 * مباشرةً على هذا النظام، والاختبارات تثبت الاتجاهات.
 */

/* ─────────────────────────── النقاط والهندسة ─────────────────────────── */

export interface Pt {
  x: number;
  y: number;
}

/** طول المتجه. */
export function dist(a: Pt, b: Pt): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** الزاوية بين متجهين بالدرجات — ٠ إلى ١٨٠، لا تهمّ اتجاه y هنا. */
export function angleBetween(v1: Pt, v2: Pt): number {
  const m1 = Math.hypot(v1.x, v1.y);
  const m2 = Math.hypot(v2.x, v2.y);
  if (m1 === 0 || m2 === 0) return NaN;
  const cos = (v1.x * v2.x + v1.y * v2.y) / (m1 * m2);
  return (Math.acos(Math.min(1, Math.max(-1, cos))) * 180) / Math.PI;
}

/** الزاوية عند رأسٍ بين شعاعين إليه — تعريف الزوايا عند نقطة N وA وB. */
export function angleAtVertex(vertex: Pt, p1: Pt, p2: Pt): number {
  return angleBetween(vec(vertex, p1), vec(vertex, p2));
}

/** متجه من a إلى b. */
export function vec(a: Pt, b: Pt): Pt {
  return { x: b.x - a.x, y: b.y - a.y };
}

/**
 * المسافة العمودية الموقَّعة من نقطة إلى خطّ (a→b).
 *
 * الإشارة بموجبها «نحو الأمام» — الوجه يمين الصورة فالأمام شرقًا (+x). والقاعدة
 * ثابتة لا شرطية: للمستقيم الموجَّه (dx,dy) على الشاشة، يكون الجانب الأمامي هو
 * الجانب الذي تُعطي `(dx·vy − dy·vx)` عنده قيمةً سالبة، فيُقلَب الموجب صراحةً
 * — والاختبارات تثبت ذلك بحالةٍ تركيبية معلومة.
 */
export function lateralOffset(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const cross = dx * (p.y - a.y) - dy * (p.x - a.x);
  const len = Math.hypot(dx, dy);
  if (len === 0) return NaN;
  // القسمة على الطول تعطي المسافة الحقيقية، والسالب يثبّت «الأمام موجب».
  return -cross / len;
}

/** مسافة عمودية غير موقَّعة من نقطة إلى خطّ. */
export function perpDistance(p: Pt, a: Pt, b: Pt): number {
  return Math.abs(lateralOffset(p, a, b));
}

/** إسقاط نقطة على خطّ (a→b) — قدمُ العمود. */
export function projectOnLine(p: Pt, a: Pt, b: Pt): Pt {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return { ...a };
  const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  return { x: a.x + t * dx, y: a.y + t * dy };
}

/** تقريب إلى منزلة عشرية واحدة — عرضُ القياسات كلها. */
export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/* ─────────────────────────── المعالم ─────────────────────────── */

/** رموز المعالم — قائمة مغلقة: كل معلم له اسم وموضع تشريحي معلوم. */
export type LandmarkCode =
  | "S" | "N" | "A" | "B" | "Pog" | "Me" | "Gn" | "Go"
  | "Or" | "Po" | "U1A" | "U1" | "L1A" | "L1" | "OcclA" | "OcclP"
  | "D" | "Co" | "ANS" | "PNS"
  | "Prn" | "Sn" | "Ls" | "Li" | "PogS"
  | "Ar" | "Ba";

export interface LandmarkDef {
  code: LandmarkCode;
  /** الاسم العربي المعتمد في العرض. */
  ar: string;
  /** الرمز اللاتيني كما في الأدبيات. */
  en: string;
  /** دليل الوضع: أين تُوضَع النقطة على الشععة. */
  hint: string;
  /** الترتيب المقترح للوضع — القياسات تكتمل مبكرًا فيتتبع الطبيب أثرها حيًّا. */
  order: number;
  /** إلزامي للاعتماد أم اختياري (تستهلبه تحاليل بعينها). */
  required: boolean;
}

/**
 * سجل المعالم السبعة والعشرين.
 *
 * الوصف التشريحي لكل معلم هو الوصف القياسي المعروف — والغاية أن يقف الطبيب على
 * النقطة الصحيحة من الكلمة لا من الحفظ. الستة عشر الأولى إلزامية للاعتماد؛
 * والإضافية (D، Co، ANS، PNS، معالم الأنسجة الرخوة والبروفايل Prn، Sn، Ls، Li، PogS،
 * ومعلم المفصل Ar لمضلع بيورك، وBa لقاعدة الجمجمة) تخدم تحاليل بعينها فتوضع عند
 * الحاجة دون أن تحجب اعتماد التحليل الأساسي.
 */
export const LANDMARKS: LandmarkDef[] = [
  { code: "S", ar: "السرجة", en: "Sella", hint: "مركز حفرة السرج — أعمق نقطة فيها", order: 1, required: true },
  { code: "N", ar: "الأنفية", en: "Nasion", hint: "أخفض نقطة عند مفصل العظم الجبهي مع العظمين الأنفيين", order: 2, required: true },
  { code: "Or", ar: "الحجاجية", en: "Orbitale", hint: "أخفض نقطة على الحافة السفلية لمدار العين", order: 3, required: true },
  { code: "Po", ar: "الأذنية", en: "Porion", hint: "أعلى نقطة على حافة القناة السمعية الخارجية", order: 4, required: true },
  { code: "A", ar: "النقطة A", en: "Point A", hint: "أعمق نقطة على contour الفك الأعلى تحت الشوكة الأنفية", order: 5, required: true },
  { code: "B", ar: "النقطة B", en: "Point B", hint: "أعمق نقطة على contour الفك الأسفل فوق الذقن", order: 6, required: true },
  { code: "Pog", ar: "الذقنية", en: "Pogonion", hint: "أكثر نقطة أمامية في عظم الذقن", order: 7, required: true },
  { code: "Me", ar: "الذقنية السفلى", en: "Menton", hint: "أخفض نقطة في عظم الذقن", order: 8, required: true },
  { code: "Gn", ar: "الذقنية الوسطى", en: "Gnathion", hint: "منتصف القوس بين الذقنية والذقنية السفلى", order: 9, required: true },
  { code: "Go", ar: "الزّاوية", en: "Gonion", hint: "منتصف قوس زاوية الفك السفلي", order: 10, required: true },
  { code: "U1A", ar: "قمة جذّ السنّ العلوي", en: "Upper incisor apex", hint: "طرف الجذر الشفوي للقاطع العلوي المركزي", order: 11, required: true },
  { code: "U1", ar: "حافة القاطع العلوي", en: "Upper incisor edge", hint: "الحافة القاطعة للقاطع العلوي المركزي", order: 12, required: true },
  { code: "L1A", ar: "قمة جذّ السنّ السفلي", en: "Lower incisor apex", hint: "طرف الجذر الشفوي للقاطع السفلي المركزي", order: 13, required: true },
  { code: "L1", ar: "حافة القاطع السفلي", en: "Lower incisor edge", hint: "الحافة القاطعة للقاطع السفلي المركزي", order: 14, required: true },
  { code: "OcclA", ar: "الإطباقية الأمامية", en: "Anterior occlusal", hint: "نقطة على مستوى الإطباق بين القواطع — بين حافتي القاطعين", order: 15, required: true },
  { code: "OcclP", ar: "الإطباقية الخلفية", en: "Posterior occlusal", hint: "نقطة على مستوى الإطباق خلفًا عند طواحين الجانب المرسوم", order: 16, required: true },
  { code: "D", ar: "نقطة D — وسط الارتفاق", en: "Symphysis midpoint (D)", hint: "مركز ارتفاق الذقن — نقطة Steiner لقياس SND", order: 17, required: false },
  { code: "Co", ar: "رأس اللقمة", en: "Condylion", hint: "أعلى-أخلف نقطة في رأس اللقمة الفكية", order: 18, required: false },
  { code: "ANS", ar: "الشوكة الأنفية الأمامية", en: "Anterior Nasal Spine", hint: "طرف الشوكة الأنفية الأمامية — الحد الأمامي للحآنك العظمي", order: 19, required: false },
  { code: "PNS", ar: "الشوكة الأنفية الخلفية", en: "Posterior Nasal Spine", hint: "الحد الخلفي للحآنك العظمي — لاستواء الحنكي", order: 20, required: false },
  { code: "Prn", ar: "قمة الأنف — Pronasale", en: "Pronasale", hint: "أبرز نقطة أمامية على ذروة الأنف (القمة الأنفية)", order: 21, required: false },
  { code: "Sn", ar: "تحت الأنف — Subnasale", en: "Subnasale", hint: "نقطة التقاء الحافة السفلية للحاجز الأنفي مع الشفة العليا", order: 22, required: false },
  { code: "Ls", ar: "الشفة العليا — Labrale superius", en: "Labrale superius", hint: "أبرز نقطة أمامية على الحد القرمزي للشفة العليا", order: 23, required: false },
  { code: "Li", ar: "الشفة السفلى — Labrale inferius", en: "Labrale inferius", hint: "أبرز نقطة أمامية على الحد القرمزي للشفة السفلى", order: 24, required: false },
  { code: "PogS", ar: "الذقن الرخو — Soft tissue pogonion", en: "Soft tissue pogonion", hint: "أكثر نقطة أمامية على نسيج الذقن الرخو", order: 25, required: false },
  { code: "Ar", ar: "الارتكاز المفصلي — Articulare", en: "Articulare", hint: "نقطة تقاطع الحافة الخلفية لعنق اللقمة الفكية مع قاعدة الجمجمة لمضلع بيورك", order: 26, required: false },
  { code: "Ba", ar: "القاعدية — Basion", en: "Basion", hint: "أخفض نقطة على الحافة الأمامية للثقبة العظمى (Foramen Magnum)", order: 27, required: false },
];

export const LANDMARK_ORDER: LandmarkCode[] =
  [...LANDMARKS].sort((a, b) => a.order - b.order).map((l) => l.code);

const LANDMARK_SET: ReadonlySet<string> = new Set(LANDMARKS.map((l) => l.code));

export function isCephLandmarkCode(value: unknown): value is LandmarkCode {
  return typeof value === "string" && LANDMARK_SET.has(value);
}

export function landmarkDef(code: LandmarkCode): LandmarkDef {
  return LANDMARKS.find((l) => l.code === code) as LandmarkDef;
}

/** المعالم التي لا يُعتمد تحليلٌ بدونها — منشِقّة من خاصية الإلزام في التعريفات نفسها. */
export const REQUIRED_LANDMARKS: LandmarkCode[] =
  LANDMARKS.filter((l) => l.required).map((l) => l.code);

/** المعالم الاختيارية — تخدم تحاليل موسّعة ولا تحجب اعتماد الأساس. */
export const OPTIONAL_LANDMARKS: LandmarkCode[] =
  LANDMARKS.filter((l) => !l.required).map((l) => l.code);

/* ─────────────────────────── المعايرة ─────────────────────────── */

/**
 * المقياس: مليمتر لكل بكسل.
 *
 * نقطتان معلومة المسافة الحقيقية على الشععة (كرة معايرة أو مسطرة مدمجة) تحسمان
 * العلاقة بين بكسل الصورة والعالم الحقيقي. وكل قياسٍ طُوليّ يمرّ بها — والزوايا
 * لا تحتاجها (نسبةٌ بين أطوال لا تتأثر بالتكبير).
 */
export function computeMmPerPixel(p1: Pt, p2: Pt, realMm: number): number {
  if (!Number.isFinite(realMm) || realMm <= 0) return NaN;
  const pixels = dist(p1, p2);
  if (pixels <= 0) return NaN;
  return realMm / pixels;
}

/** تحويل طولٍ بالبكسل إلى مليمتر بمقياس معلوم.
 *
 * بلا مقياس (أو بمقياسٍ تالف) تعيد NaN لا صفرًا: صفرٌ مقنع أخطر من «—»،
 * فهو رقمٌ يُقرأ ويُعتمد ولم يُقس أصلًا.
 */
export function pixelsToMm(pixels: number, mmPerPixel: number): number {
  if (!Number.isFinite(mmPerPixel) || mmPerPixel <= 0 || !Number.isFinite(pixels)) return NaN;
  return pixels * mmPerPixel;
}

/* ─────────────────────────── القياسات ومدارس التحليل ─────────────────────────── */

export type MeasurementGroup = "sagittal" | "vertical" | "dental" | "softTissue";

export const GROUP_LABEL: Record<MeasurementGroup, string> = {
  sagittal: "الهيكلي — أفقي",
  vertical: "الهيكلي — عمودي",
  dental: "الأسنان",
  softTissue: "الأنسجة الرخوة والبروفايل",
};

/** مدارس وتحليلات كبار علماء التقويم الكلاسيكية المعتمدة (توازي WebCeph). */
export type CephSchool =
  | "all"
  | "webceph"
  | "steiner"
  | "tweed"
  | "downs"
  | "mcnamara"
  | "ricketts"
  | "jarabak"
  | "kim"
  | "wits"
  | "softTissue";

export interface CephSchoolDef {
  id: CephSchool;
  nameAr: string;
  nameEn: string;
  author: string;
  descAr: string;
}

export const CEPH_SCHOOLS: CephSchoolDef[] = [
  { id: "all", nameAr: "الكل", nameEn: "All Analyses", author: "الجميع", descAr: "عرض كافة القياسات السيفالومترية الـ 49 لجميع المدارس" },
  { id: "webceph", nameAr: "ويب سيف الشامل", nameEn: "WebCeph Comprehensive", author: "WebCeph / AssembleCircle", descAr: "التحليل القياسي الشامل لبرنامج WebCeph متضمناً مؤشرات كيم ومضلع بيورك والبروفايل ومؤشر القلع" },
  { id: "steiner", nameAr: "شتاينر", nameEn: "Steiner Analysis", author: "Cecil C. Steiner (1953)", descAr: "تحليل شتاينر الكلاسيكي للعلاقات الهيكلية السهمية وميل القواطع بالنسبة لقاعدة الجمجمة SN" },
  { id: "tweed", nameAr: "تويد", nameEn: "Tweed Triangle", author: "Charles H. Tweed (1946)", descAr: "مثلث تويد التشخيصي الشهير (FMA + FMIA + IMPA = 180°) لتحديد وضع القاطع السفلي واستقرار الإطباق" },
  { id: "downs", nameAr: "داونز", nameEn: "Downs Analysis", author: "William B. Downs (1948)", descAr: "تحليل داونز لتقييم النمط الهيكلي وتحدب الوجه ومستويات فرانكفورت والإطباق وميل AB" },
  { id: "mcnamara", nameAr: "مكنمارا", nameEn: "McNamara Analysis", author: "James A. McNamara (1984)", descAr: "تحليل مكنمارا للأبعاد الهيكلية الحقيقية للفكين Co-A و Co-Gn والارتفاع الوجهي السفلي وعمود نازيون" },
  { id: "ricketts", nameAr: "ريكتس", nameEn: "Ricketts Analysis", author: "Robert M. Ricketts (1960)", descAr: "تحليل ريكتس للبروفايل الجمالي E-Line ومحور الوجه وموضع القاطع العلوي A-Pog" },
  { id: "jarabak", nameAr: "جاراك وبيورك", nameEn: "Jarabak & Bjork", author: "Joseph R. Jarabak & Arne Bjork", descAr: "مضلع بيورك الثلاثي (Bjork Polygon Sum) ونسبة جاراك لتحديد اتجاه دوران نمو الفك السفلي" },
  { id: "kim", nameAr: "كيم (Kim Indicators)", nameEn: "Kim Analysis (APDI & ODI)", author: "Young H. Kim (1978)", descAr: "مؤشرات كيم لتشخيص العضة المفتوحة والعميقة وعلاقة الفكين السهمية (APDI و ODI وعامل الدمج CF ومؤشر القلع)" },
  { id: "wits", nameAr: "ويتس", nameEn: "Wits Appraisal", author: "Alex Jacobson (1975)", descAr: "تقييم ويتس السهمي لعلاقة الفكين المسقطة عمودياً على مستوى الإطباق الوظيفي" },
  { id: "softTissue", nameAr: "الأنسجة الرخوة والبروفايل", nameEn: "Soft Tissue & Esthetics", author: "Holdaway / Ricketts / Burstone", descAr: "التحليل الجمالي للأنسجة الرخوة والزاوية الأنفية الشفوية وبروز الشفاه بالنسبة لخط ريكتس" },
];

export interface MeasurementDef {
  code: string;
  ar: string;
  /** الاسم الإنجليزي المعتمد في الأدبيات — للتقرير ثنائي اللغة. */
  en: string;
  group: MeasurementGroup;
  /** المدارس التي ينتمي إليها القياس لفرز التبويبات بنقرة واحدة كما في WebCeph. */
  schools: CephSchool[];
  unit: "°" | "mm" | "%" | "";
  /** المعالم اللازمة لهذا القياس وحده. */
  needs: LandmarkCode[];
  /**
   * المعدل المرجعي من الأدبيات — وسيلةُ عيّناتٍ تُعرض للطبيب مرجعًا لا حكمًا.
   * `mean` و`tol` يحصران المدى المتعارف: [mean−tol, mean+tol].
   */
  mean: number;
  tol: number;
  /** كيف وُجد المعدل — يُعرض تحت الجدول بندرةِ المصدر. */
  source: string;
  /** تفسير اتجاه القيمة — يُعرض عند المزاج لمن يحتاجه. */
  note?: string;
}

/**
 * القياسات السيفالومترية التسعة والأربعون (مطابقة ومعززة عن معايير WebCeph العالمية).
 *
 * كل تعريف تحته متجهاته حرفيًا. الرموز بأسمائها المتعارفة، والمجموعات أربعة:
 * أفقي هيكلي، وعمودي هيكلي، وأسنان، وأنسجة رخوة وبروفايل جمالي. والمعدلات
 * هنا هي الافتراضية المدمجة — والنظام المرجعي في القاعدة (ceph_reference_sets)
 * يقبل مجموعات محلية أغنى (بالعمر والجنس والانحراف المعياري) تعرض بدلها حين تُختار للدراسة.
 */
export const MEASUREMENTS: MeasurementDef[] = [
  { code: "SNA", ar: "SNA — موضع الفك الأعلى", en: "SNA", group: "sagittal", schools: ["steiner", "webceph"], unit: "°", needs: ["S", "N", "A"], mean: 82, tol: 2, source: "Steiner / WebCeph", note: "الأعلى: الفك الأعلى أكثر تقدمًا أو N خلفيّ الموضع" },
  { code: "SNB", ar: "SNB — موضع الفك الأسفل", en: "SNB", group: "sagittal", schools: ["steiner", "webceph"], unit: "°", needs: ["S", "N", "B"], mean: 80, tol: 2, source: "Steiner / WebCeph", note: "الأعلى: الفك الأسفل أكثر تقدمًا؛ الأدنى: تراجعٌ عن SN" },
  { code: "ANB", ar: "ANB — العلاقة الفكية", en: "ANB", group: "sagittal", schools: ["steiner", "webceph"], unit: "°", needs: ["S", "N", "A", "B"], mean: 2, tol: 2, source: "Steiner / WebCeph", note: "فوق المدى: نحو الصنف الثاني؛ تحت الصفر: نحو الثالث" },
  { code: "SND", ar: "SND — موضع وسط الارتفاق", en: "S-N-D", group: "sagittal", schools: ["steiner"], unit: "°", needs: ["S", "N", "D"], mean: 77, tol: 2, source: "Steiner", note: "يقرأ موضع وسط الذقن دون تأثير قمة الارتفاق" },
  { code: "WITS", ar: "WITS — علاقة الفكّين على الإطباقية", en: "Wits appraisal", group: "sagittal", schools: ["wits", "webceph"], unit: "mm", needs: ["A", "B", "OcclA", "OcclP"], mean: -1, tol: 1, source: "Jacobson / WebCeph", note: "الأعلى نحو الصنف الثاني — والمنشور (Jacobson): −١ للذكور و٠ للإناث؛ ويتأثر بميل مستوى الإطباق" },
  { code: "CONV", ar: "التحدّب — A على خط N-Pog", en: "Convexity (A to N-Pog)", group: "sagittal", schools: ["downs"], unit: "mm", needs: ["A", "N", "Pog"], mean: 0, tol: 2, source: "Downs", note: "الأمام موجب — أمام الخط نحو الصنف الثاني (بروفايل محدب)؛ وخلفه نحو الثالث" },
  { code: "CONV_ANGLE", ar: "زاوية التحدّب N-A-Pog", en: "Angle of convexity", group: "sagittal", schools: ["downs"], unit: "°", needs: ["N", "A", "Pog"], mean: 0, tol: 5.1, source: "Downs", note: "موقَّعة كما نشرها Downs: موجب بروفايل محدب (نحو الصنف الثاني) وسالب مقعّد (نحو الثالث) — والمدى المنشور −8.5 إلى +10" },
  { code: "AB_PLANE", ar: "زاوية مستوى A-B مع الخط الوجهي", en: "A-B plane angle", group: "sagittal", schools: ["downs"], unit: "°", needs: ["N", "Pog", "A", "B"], mean: -4.6, tol: 3.9, source: "Downs", note: "موقَّعة كما نشرها Downs: سالب نحو الصنف الثاني (ارتداد B عن A) وموجب نحو الثالث" },
  { code: "FH_AB", ar: "FH مع مستوى AB (داونز/كيم)", en: "FH to AB", group: "sagittal", schools: ["downs", "kim", "webceph"], unit: "°", needs: ["Or", "Po", "A", "B"], mean: 81, tol: 3, source: "Downs / Kim / WebCeph", note: "الزاوية بين مستوى فرانكفورت ومستقيم AB (المعدل 81°±3°): >84° صنف ثالث، <78° صنف ثانٍ" },
  { code: "APDI", ar: "مؤشر خلل الفكين السهمي APDI", en: "APDI", group: "sagittal", schools: ["kim", "webceph"], unit: "°", needs: ["Or", "Po", "A", "B"], mean: 85.98, tol: 4.0, source: "Kim / WebCeph", note: "مؤشر كيم السهمي (85.98°±4°): >90° صنف ثالث هيكلي، <82° صنف ثانٍ هيكلي" },
  { code: "FANGLE", ar: "الزاوية الوجهية FH-NPog", en: "Facial angle", group: "sagittal", schools: ["downs"], unit: "°", needs: ["N", "Pog", "Or", "Po"], mean: 87.8, tol: 3.6, source: "Downs", note: "الأعلى: ذقنٌ أكثر تقدمًا" },
  { code: "MAX_LEN", ar: "الطول الفعلي للفك الأعلى Co-A", en: "Effective maxillary length", group: "sagittal", schools: ["mcnamara"], unit: "mm", needs: ["Co", "A"], mean: 94, tol: 5, source: "McNamara 1984", note: "McNamara ١٩٨٤: البالغة ≈٩٤ مم والذكر أعلى — تُحسّن بمجموعة مرجعية بالعمر والجنس" },
  { code: "MAND_LEN", ar: "الطول الفعلي للفك الأسفل Co-Gn", en: "Effective mandibular length", group: "sagittal", schools: ["mcnamara"], unit: "mm", needs: ["Co", "Gn"], mean: 122, tol: 5, source: "McNamara 1984", note: "McNamara ١٩٨٤: ١٢٠–١٢٣ مم للبالغة مع Co-A ≈٩٤" },
  { code: "MM_DIFF", ar: "الفرق الفعلي بين الفكّين", en: "Maxillomandibular differential", group: "sagittal", schools: ["mcnamara"], unit: "mm", needs: ["Co", "A", "Gn"], mean: 28, tol: 4, source: "McNamara 1984", note: "McNamara ١٩٨٤: ٢٦–٢٩ مم للبالغة والذكر أعلى قليلًا — مشتق من القياسين" },
  { code: "A_NPERP", ar: "بُعد A عن عمود N", en: "A to N-perpendicular", group: "sagittal", schools: ["mcnamara", "webceph"], unit: "mm", needs: ["N", "Or", "Po", "A"], mean: 0.5, tol: 0.5, source: "McNamara / WebCeph", note: "الأمام موجب — والمنشور (McNamara): من ٠ إلى +١ مم أمام العمود للبالغين" },
  { code: "POG_NPERP", ar: "بُعد Pog عن عمود N", en: "Pog to N-perpendicular", group: "sagittal", schools: ["mcnamara", "webceph"], unit: "mm", needs: ["N", "Or", "Po", "Pog"], mean: -2, tol: 2, source: "McNamara / WebCeph", note: "الأمام موجب — والمنشور (McNamara): من −٤ إلى ٠ مم خلف العمود للبالغين، والإناث −٤ إلى −٢" },
  { code: "FMA", ar: "FMA — FH مع مستوى الفك السفلي", en: "FMA", group: "vertical", schools: ["tweed", "downs", "webceph"], unit: "°", needs: ["Or", "Po", "Me", "Go"], mean: 25, tol: 3, source: "Tweed / WebCeph", note: "الأعلى: نموٌّ مائل للأفقي؛ الأدنى: للعمقي" },
  { code: "SNGOGN", ar: "SN-GoGn — انحدار الفك", en: "SN-GoGn", group: "vertical", schools: ["steiner", "webceph"], unit: "°", needs: ["S", "N", "Me", "Go"], mean: 32, tol: 5, source: "Steiner" },
  { code: "JARABAK", ar: "نسبة Jarabak — (S-Go)/(N-Me)", en: "Jarabak ratio", group: "vertical", schools: ["jarabak", "webceph"], unit: "%", needs: ["S", "N", "Me", "Go"], mean: 65, tol: 5, source: "Jarabak", note: "الأدنى من ٦٢: اتجاه عمودي؛ الأعلى من ٦٨: اتجاه أفقي تقريبًا" },
  { code: "SADDLE", ar: "زاوية السرج N-S-Ar", en: "Saddle angle (N-S-Ar)", group: "vertical", schools: ["jarabak", "steiner", "webceph"], unit: "°", needs: ["N", "S", "Ar"], mean: 123, tol: 5, source: "Bjork / Jarabak", note: "زاوية قاعدة الجمجمة الخلفية (123°±5°): الزاوية الكبيرة (>128°) ترجع المفصل الفكي للخلف وتزيد من ميل الصنف الثاني" },
  { code: "ARTICULAR", ar: "زاوية الارتكاز المفصلي S-Ar-Go", en: "Articular angle (S-Ar-Go)", group: "vertical", schools: ["jarabak", "webceph"], unit: "°", needs: ["S", "Ar", "Go"], mean: 143, tol: 6, source: "Bjork / Jarabak", note: "زاوية المفصل الفكي (143°±6°): الأكبر تزيد من الطول العمودي للوجه وتدير الفك للأسفل والخلف" },
  { code: "GONIAL", ar: "زاوية الفك السفلي Ar-Go-Me", en: "Gonial angle", group: "vertical", schools: ["jarabak", "webceph"], unit: "°", needs: ["Ar", "Go", "Me"], mean: 122.38, tol: 4.9, source: "Bjork / Jarabak / WebCeph", note: "زاوية زاوية الفك (122.38°±4.9°): تحدد ميلان جسم ورأد الفك السفلي؛ الزاوية المفتوحة ترتبط بالنمو العمودي وعضة مفتوحة" },
  { code: "BJORK_SUM", ar: "مجموع مضلع بيورك (Bjork Sum)", en: "Bjork sum", group: "vertical", schools: ["jarabak", "webceph"], unit: "°", needs: ["N", "S", "Ar", "Go", "Me"], mean: 393.97, tol: 3.7, source: "Bjork / WebCeph", note: "مجموع زوايا مضلع بيورك الثلاث (393.97°±3.7°): >400° نمو عمودي ودوران الفك مع عقارب الساعة (Clockwise / Open bite)، <390° نمو أفقي ودوران عكس عقارب الساعة (Counter-clockwise / Deep bite)" },
  { code: "AB_MAND", ar: "مستوى AB مع الفك السفلي", en: "A-B to mandibular plane", group: "vertical", schools: ["kim", "webceph"], unit: "°", needs: ["A", "B", "Me", "Go"], mean: 69.3, tol: 2.5, source: "Kim / WebCeph", note: "الزاوية بين مستقيم AB ومستوى الفك السفلي (المعدل 69.3°±2.5°): ركيزة مؤشر كيم لعضة القواطع ODI" },
  { code: "PP_FH", ar: "المستوى الحنكي مع FH", en: "Palatal plane to FH", group: "vertical", schools: ["kim", "downs", "webceph"], unit: "°", needs: ["ANS", "PNS", "Or", "Po"], mean: 3.0, tol: 2.0, source: "Kim", note: "ميل الحنك العظمي بالنسبة لمستوى فرانكفورت (3°±2°)" },
  { code: "ODI", ar: "مؤشر عمق العضة ODI", en: "ODI", group: "vertical", schools: ["kim", "webceph"], unit: "°", needs: ["A", "B", "Me", "Go"], mean: 73.35, tol: 5.9, source: "Kim / WebCeph", note: "مؤشر كيم لعمق العضة (73.35°±5.9°): >79° ميل لعضة عميقة، <67° ميل لعضة مفتوحة هيكلية" },
  { code: "CF", ar: "عامل الدمج (Combination Factor)", en: "Combination factor", group: "vertical", schools: ["kim", "webceph"], unit: "°", needs: ["Or", "Po", "A", "B", "Me", "Go"], mean: 159.3, tol: 7.1, source: "Kim / WebCeph", note: "عامل الدمج التشخيصي (159.3°±7.1°): يجمع APDI وODI لتقييم صعوبة الحالة واستجابة العلاج" },
  { code: "SN_OCCL", ar: "مستوى الإطباق مع SN", en: "SN to occlusal plane", group: "vertical", schools: ["steiner"], unit: "°", needs: ["S", "N", "OcclA", "OcclP"], mean: 14, tol: 2, source: "Steiner" },
  { code: "OCCL_FH", ar: "مستوى الإطباق مع FH", en: "Cant of occlusal plane", group: "vertical", schools: ["downs", "webceph"], unit: "°", needs: ["Or", "Po", "OcclA", "OcclP"], mean: 9.3, tol: 3.8, source: "Downs / WebCeph" },
  { code: "YAXIS", ar: "محور Y — SGn مع SN", en: "Y-axis (SGn-SN)", group: "vertical", schools: ["steiner"], unit: "°", needs: ["S", "N", "Gn"], mean: 67, tol: 5, source: "Steiner" },
  { code: "YAXIS_FH", ar: "محور Y — SGn مع FH (داونز)", en: "Y-axis (SGn-FH)", group: "vertical", schools: ["downs"], unit: "°", needs: ["S", "Gn", "Or", "Po"], mean: 59.4, tol: 3.9, source: "Downs", note: "الأعلى: نموٌّ أكثر عموديةً (ميل للأفقي)" },
  { code: "LAFH", ar: "نسبة الطول الوجهي الأمامي السفلي", en: "Lower anterior facial height ratio", group: "vertical", schools: ["mcnamara"], unit: "%", needs: ["N", "ANS", "Me"], mean: 55, tol: 3, source: "McNamara", note: "ANS-Me نسبةً من N-Me — والمنشور ≈٥٥٪" },
  { code: "OVERJET", ar: "البروز الأفقي للقواطع (Overjet)", en: "Overjet", group: "dental", schools: ["steiner", "webceph"], unit: "mm", needs: ["U1", "L1", "OcclA", "OcclP"], mean: 2.0, tol: 2.0, source: "Standard / WebCeph", note: "المسافة الأفقية بين حافة القاطع العلوي والسفلي مسقطة على مستوى الإطباق (المعدل 2 مم)" },
  { code: "OVERBITE", ar: "التغطية العمودية للقواطع (Overbite)", en: "Overbite", group: "dental", schools: ["steiner", "webceph"], unit: "mm", needs: ["U1", "L1", "OcclA", "OcclP"], mean: 2.0, tol: 2.0, source: "Standard / WebCeph", note: "التغطية العمودية للقاطع العلوي فوق السفلي عمودياً على مستوى الإطباق (المعدل 2 مم)" },
  { code: "IMPA", ar: "IMPA — القاطع السفلي مع الفك", en: "IMPA", group: "dental", schools: ["tweed", "webceph"], unit: "°", needs: ["L1A", "L1", "Me", "Go"], mean: 90, tol: 3.5, source: "Tweed / WebCeph", note: "الأعلى: قاطعٌ سفلي مائل للأمام" },
  { code: "FMIA", ar: "FMIA — القاطع السفلي مع FH", en: "FMIA", group: "dental", schools: ["tweed"], unit: "°", needs: ["Or", "Po", "L1A", "L1", "Me", "Go"], mean: 65, tol: 7, source: "Tweed", note: "مثلث Tweed: FMA + IMPA + FMIA = ١٨٠" },
  { code: "U1SN", ar: "U1-SN — ميل القاطع العلوي", en: "U1 to SN", group: "dental", schools: ["steiner", "webceph"], unit: "°", needs: ["S", "N", "U1A", "U1"], mean: 104, tol: 5, source: "Steiner / WebCeph" },
  { code: "U1NA_A", ar: "زاوية U1-NA", en: "U1 to NA (deg)", group: "dental", schools: ["steiner", "webceph"], unit: "°", needs: ["N", "A", "U1A", "U1"], mean: 22, tol: 5, source: "Steiner / WebCeph" },
  { code: "U1NA_D", ar: "بُعد U1-NA (مم)", en: "U1 to NA (mm)", group: "dental", schools: ["steiner", "webceph"], unit: "mm", needs: ["N", "A", "U1"], mean: 4, tol: 3, source: "Steiner / WebCeph", note: "الأمام موجب" },
  { code: "L1NB_A", ar: "زاوية L1-NB", en: "L1 to NB (deg)", group: "dental", schools: ["steiner", "webceph"], unit: "°", needs: ["N", "B", "L1A", "L1"], mean: 25, tol: 5, source: "Steiner / WebCeph" },
  { code: "L1NB_D", ar: "بُعد L1-NB (مم)", en: "L1 to NB (mm)", group: "dental", schools: ["steiner", "webceph"], unit: "mm", needs: ["N", "B", "L1"], mean: 4, tol: 2, source: "Steiner / WebCeph", note: "الأمام موجب — ويقارَب مع بُعد Pog-NB في التوازن" },
  { code: "POG_NB_D", ar: "بُعد Pog-NB (مم)", en: "Pog to NB (linear)", group: "dental", schools: ["steiner"], unit: "mm", needs: ["N", "B", "Pog"], mean: 1, tol: 1, source: "Steiner", note: "قياس التوازن الذقني: يقترب من بُعد L1-NB في التوازن" },
  { code: "INTER", ar: "الزاوية القاطعية U1-L1", en: "Interincisal angle", group: "dental", schools: ["steiner", "downs", "webceph"], unit: "°", needs: ["U1A", "U1", "L1A", "L1"], mean: 128, tol: 5.3, source: "Steiner / WebCeph", note: "الأدنى: بروزٌ قاطعيّ متبادل؛ الأعلى: ارتداد" },
  { code: "L1OP", ar: "القاطع السفلي مع الإطباقية", en: "L1 to occlusal plane", group: "dental", schools: ["downs"], unit: "°", needs: ["OcclA", "OcclP", "L1A", "L1"], mean: 14.5, tol: 5.5, source: "Downs", note: "انحراف محور القاطع السفلي عن عمود مستوى الإطباق — يُقرأ كما نشره Downs مقدارًا موجبًا (٠ = عمودي على المستوى) والمدى المنشور 3.5 إلى 20" },
  { code: "U1_APOG", ar: "بُعد U1 عن خط A-Pog (مم)", en: "U1 to A-Pog (linear)", group: "dental", schools: ["ricketts"], unit: "mm", needs: ["A", "Pog", "U1"], mean: 1, tol: 2, source: "Ricketts", note: "الأمام موجب — مرجع موضع القاطع العلوي إلى الخط الشفوي العظمي" },
  { code: "EXT_INDEX", ar: "مؤشر القلع (موقوف للمراجعة)", en: "Extraction Index", group: "dental", schools: ["kim", "webceph"], unit: "", needs: ["Or", "Po", "A", "B", "Me", "Go"], mean: 153.8, tol: 7.8, source: "Kim / WebCeph", note: "أُوقف الحساب لحين توحيد التعريف واعتماده سريريًا." },
  { code: "E_LINE_UL", ar: "بعد الشفة العليا عن خط ريكتس E-Line (مم)", en: "Upper lip to E-plane", group: "softTissue", schools: ["ricketts", "softTissue", "webceph"], unit: "mm", needs: ["Prn", "PogS", "Ls"], mean: -4, tol: 2, source: "Ricketts / WebCeph", note: "الخط الجمالي Prn-PogS: الشفة العليا تقع خلف الخط بمقدار −4 مم تقريبًا لدى البالغين، والأمام موجب" },
  { code: "E_LINE_LL", ar: "بعد الشفة السفلى عن خط ريكتس E-Line (مم)", en: "Lower lip to E-plane", group: "softTissue", schools: ["ricketts", "softTissue", "webceph"], unit: "mm", needs: ["Prn", "PogS", "Li"], mean: -2, tol: 2, source: "Ricketts / WebCeph", note: "الشفة السفلى تقع خلف خط ريكتس بمقدار −2 مم تقريبًا، والأمام موجب" },
  { code: "NASOLABIAL", ar: "الزاوية الأنفية الشفوية Prn-Sn-Ls", en: "Nasolabial angle", group: "softTissue", schools: ["softTissue", "webceph"], unit: "°", needs: ["Prn", "Sn", "Ls"], mean: 102, tol: 8, source: "Holdaway / McNamara / WebCeph", note: "الزاوية عند Sn بين Prn وLs: الحادة (<90°) تشير لبروز الشفة أو انحدار الأنف، والمنفرجة (>110°) لتراجع الشفة" },
];

const MEASUREMENT_SET: ReadonlySet<string> = new Set(MEASUREMENTS.map((m) => m.code));

export function isCephMeasurementCode(value: unknown): value is string {
  return typeof value === "string" && MEASUREMENT_SET.has(value);
}

export type LandmarkMap = Partial<Record<LandmarkCode, Pt>>;

/**
 * قيمة قياسٍ واحد من خريطة معالم — نفس الدوالّ التي تُختم في القاعدة عند الاعتماد.
 *
 * كل فرع موثَّق بمتجهاته. والقياسات الطولية (mm) تُضرب في المقياس؛ وغباءُ
 * المقياس (NaN) يجعلها غير متاحة بينما الزوايا تعمل — فالطبيب يرى الأنغام قبل
 * أن تكتمل المعايرة.
 */
export function measure(code: string, L: LandmarkMap, mmPerPixel: number): number {
  const p = (c: LandmarkCode): Pt => L[c] as Pt;
  const has = (...cs: LandmarkCode[]): boolean => cs.every((c) => L[c] != null);

  switch (code) {
    case "SNA": {
      if (!has("S", "N", "A")) return NaN;
      return angleAtVertex(p("N"), p("S"), p("A"));
    }
    case "SNB": {
      if (!has("S", "N", "B")) return NaN;
      return angleAtVertex(p("N"), p("S"), p("B"));
    }
    case "ANB": {
      const sna = measure("SNA", L, mmPerPixel);
      const snb = measure("SNB", L, mmPerPixel);
      return sna - snb;
    }
    case "WITS": {
      if (!has("A", "B", "OcclA", "OcclP")) return NaN;
      // قدمُ العمود لكلٍّ من A وB على مستوى الإطباق، ثم المسافة بينهما على
      // اتجاه المستوى نفسه موجبًا نحو الأمام. القيم الأكبر نحو الصنف الثاني.
      const fa = projectOnLine(p("A"), p("OcclA"), p("OcclP"));
      const fb = projectOnLine(p("B"), p("OcclA"), p("OcclP"));
      let dir = vec(fb, fa);
      if (dir.x < 0) dir = { x: -dir.x, y: -dir.y };
      const len = Math.hypot(dir.x, dir.y);
      if (len === 0) return NaN;
      const along = ((fa.x - fb.x) * dir.x + (fa.y - fb.y) * dir.y) / len;
      return pixelsToMm(along, mmPerPixel);
    }
    case "CONV": {
      if (!has("A", "N", "Pog")) return NaN;
      return pixelsToMm(lateralOffset(p("A"), p("N"), p("Pog")), mmPerPixel);
    }
    case "FANGLE": {
      if (!has("N", "Pog", "Or", "Po")) return NaN;
      return angleBetween(vec(p("Or"), p("Po")), vec(p("N"), p("Pog")));
    }
    case "FMA": {
      if (!has("Or", "Po", "Me", "Go")) return NaN;
      return angleBetween(vec(p("Or"), p("Po")), vec(p("Me"), p("Go")));
    }
    case "SNGOGN": {
      if (!has("S", "N", "Me", "Go")) return NaN;
      return angleBetween(vec(p("S"), p("N")), vec(p("Go"), p("Me")));
    }
    case "JARABAK": {
      if (!has("S", "N", "Me", "Go")) return NaN;
      const post = pixelsToMm(dist(p("S"), p("Go")), mmPerPixel);
      const ant = pixelsToMm(dist(p("N"), p("Me")), mmPerPixel);
      if (ant === 0) return NaN;
      return (post / ant) * 100;
    }
    case "IMPA": {
      if (!has("L1A", "L1", "Me", "Go")) return NaN;
      return angleBetween(vec(p("L1A"), p("L1")), vec(p("Me"), p("Go")));
    }
    case "FMIA": {
      const fma = measure("FMA", L, mmPerPixel);
      const impa = measure("IMPA", L, mmPerPixel);
      // علاقة Tweed: مجموع زوايا مثلثه الثلاث ١٨٠.
      return 180 - fma - impa;
    }
    case "U1SN": {
      if (!has("S", "N", "U1A", "U1")) return NaN;
      return angleBetween(vec(p("N"), p("S")), vec(p("U1A"), p("U1")));
    }
    case "U1NA_A": {
      if (!has("N", "A", "U1A", "U1")) return NaN;
      // الزاوية الكلاسيكية بين مستقيمي NA ومحور القاطع — وهي **الحادة** (٠–٩٠):
      // على شععة حقيقية القمة فوق الحافة، فشعاعا NA والمحور ينزلان معًا وتعطي
      // angleBetween الزاوية الحادة مباشرة. أما إن عُكس اتجاه المحور في الرسم فالناتج
      // متممة — والتعريف بين المستقيمين لا بين الشعاعين: min(θ, 180−θ).
      const a = angleBetween(vec(p("N"), p("A")), vec(p("U1A"), p("U1")));
      return a > 90 ? 180 - a : a;
    }
    case "U1NA_D": {
      if (!has("N", "A", "U1")) return NaN;
      return pixelsToMm(lateralOffset(p("U1"), p("N"), p("A")), mmPerPixel);
    }
    case "L1NB_A": {
      if (!has("N", "B", "L1A", "L1")) return NaN;
      // كما في U1NA_A: الزاوية الحادة بين المستقيمين لا بين الشعاعين — فلا تنقلب
      // مع اتجاه رسم المحور، ويخرج ميل القاطع الحقيقي عن NB لا متممته.
      const a = angleBetween(vec(p("N"), p("B")), vec(p("L1A"), p("L1")));
      return a > 90 ? 180 - a : a;
    }
    case "L1NB_D": {
      if (!has("N", "B", "L1")) return NaN;
      return pixelsToMm(lateralOffset(p("L1"), p("N"), p("B")), mmPerPixel);
    }
    case "INTER": {
      if (!has("U1A", "U1", "L1A", "L1")) return NaN;
      return 180 - angleBetween(vec(p("U1A"), p("U1")), vec(p("L1A"), p("L1")));
    }
    case "L1OP": {
      if (!has("OcclA", "OcclP", "L1A", "L1")) return NaN;
      // قراءة Downs كما نشرها: مقدارُ انحراف المحور عن العمود على مستوى
      // الإطباق، موجبًا محضًا (٠ = عمودي، والمدى المنشور 3.5–20 كله موجب)
      // — لا إشارة بروزٍ فيها. والصيغة |90−θ| محصّنة من اتجاه رسم المحور
      // والمستوى معًا: قلبُ أيّ متجه يقلب θ إلى متممتها ولا يغيّر الناتج.
      const a = angleBetween(vec(p("L1A"), p("L1")), vec(p("OcclA"), p("OcclP")));
      return Math.abs(90 - a);
    }
    case "YAXIS": {
      if (!has("S", "N", "Gn")) return NaN;
      return angleBetween(vec(p("S"), p("N")), vec(p("S"), p("Gn")));
    }
    case "SND": {
      if (!has("S", "N", "D")) return NaN;
      return angleAtVertex(p("N"), p("S"), p("D"));
    }
    case "POG_NB_D": {
      if (!has("N", "B", "Pog")) return NaN;
      return pixelsToMm(lateralOffset(p("Pog"), p("N"), p("B")), mmPerPixel);
    }
    case "SN_OCCL": {
      if (!has("S", "N", "OcclA", "OcclP")) return NaN;
      return angleBetween(vec(p("S"), p("N")), vec(p("OcclP"), p("OcclA")));
    }
    case "CONV_ANGLE": {
      if (!has("N", "A", "Pog")) return NaN;
      // قراءة Downs الموقّعة كما نشرها: مقدار التحدب هو متممة الزاوية عند A،
      // وإشارتها من جهة A عن خط N-Pog (الأمام موجب كما في CONV): موجب محدب
      // نحو الصنف الثاني، وسالب مقعّد نحو الثالث، والاستقامة الكاملة صفر.
      const dev = 180 - angleAtVertex(p("A"), p("N"), p("Pog"));
      return lateralOffset(p("A"), p("N"), p("Pog")) >= 0 ? dev : -dev;
    }
    case "AB_PLANE": {
      if (!has("N", "Pog", "A", "B")) return NaN;
      // قراءة Downs الموقّعة كما نشرها (المتوسط −4.6): دوران مستقيم A-B عن
      // الخط الوجهي N-Pog بإشارته — سالبٌ حين يرتد B خلف A نحو الصنف الثاني
      // وموجب نحو الثالث. الإشارة من اتجاه الدوران نفسه على إحداثيات الصورة
      // (الأمام شرقًا)، والاختبارات تثبت الاتجاهين بتحريك B جانبيًا.
      const vNP = vec(p("N"), p("Pog"));
      const vAB = vec(p("A"), p("B"));
      const signed =
        -Math.atan2(vNP.x * vAB.y - vNP.y * vAB.x, vNP.x * vAB.x + vNP.y * vAB.y) * (180 / Math.PI);
      return signed <= -180 ? signed + 360 : signed > 180 ? signed - 360 : signed;
    }
    case "OCCL_FH": {
      if (!has("Or", "Po", "OcclA", "OcclP")) return NaN;
      return angleBetween(vec(p("Or"), p("Po")), vec(p("OcclA"), p("OcclP")));
    }
    case "YAXIS_FH": {
      if (!has("S", "Gn", "Or", "Po")) return NaN;
      return angleBetween(vec(p("Po"), p("Or")), vec(p("S"), p("Gn")));
    }
    case "U1_APOG": {
      if (!has("A", "Pog", "U1")) return NaN;
      return pixelsToMm(lateralOffset(p("U1"), p("A"), p("Pog")), mmPerPixel);
    }
    case "MAX_LEN": {
      if (!has("Co", "A")) return NaN;
      return pixelsToMm(dist(p("Co"), p("A")), mmPerPixel);
    }
    case "MAND_LEN": {
      if (!has("Co", "Gn")) return NaN;
      return pixelsToMm(dist(p("Co"), p("Gn")), mmPerPixel);
    }
    case "MM_DIFF": {
      const mand = measure("MAND_LEN", L, mmPerPixel);
      const max = measure("MAX_LEN", L, mmPerPixel);
      if (!Number.isFinite(mand) || !Number.isFinite(max)) return NaN;
      return mand - max;
    }
    case "A_NPERP":
    case "POG_NPERP": {
      const target = code === "A_NPERP" ? "A" : "Pog";
      if (!has("N", "Or", "Po", target as LandmarkCode)) return NaN;
      // عمود Naser: مستقيم من N عموديًا على FH. موجبه الأمام — ولذلك يوجَّه
      // المستقيم نحو أسفل الشاشة (الجانب الشرقي عنه هو الأمام، كما ثبت بالاختبار).
      const fh = vec(p("Po"), p("Or"));
      const len = Math.hypot(fh.x, fh.y);
      if (len === 0) return NaN;
      const down = { x: (-fh.y / len) * 100, y: (fh.x / len) * 100 };
      const anchor = { x: p("N").x + down.x, y: p("N").y + down.y };
      return pixelsToMm(lateralOffset(p(target as LandmarkCode), p("N"), anchor), mmPerPixel);
    }
    case "LAFH": {
      if (!has("N", "ANS", "Me")) return NaN;
      // نسبة McNamara: الطول السفلي ANS-Me من الكلي N-Me — نسبةُ أطوالٍ
      // بالبكسل تعادل نسبة الأطوال الحقيقية، وتحتاج المقياس كما سائر الطوليات.
      const total = pixelsToMm(dist(p("N"), p("Me")), mmPerPixel);
      const lower = pixelsToMm(dist(p("ANS"), p("Me")), mmPerPixel);
      if (!Number.isFinite(total) || total === 0 || !Number.isFinite(lower)) return NaN;
      return (lower / total) * 100;
    }
    case "E_LINE_UL": {
      if (!has("Prn", "PogS", "Ls")) return NaN;
      // خط ريكتس الجمالي E-Line يمتد من Prn (قمة الأنف) إلى PogS (الذقن الرخو).
      // الإزاحة الجانبية الموقعة: الأمام شرقًا (+x) موجب.
      return pixelsToMm(lateralOffset(p("Ls"), p("Prn"), p("PogS")), mmPerPixel);
    }
    case "E_LINE_LL": {
      if (!has("Prn", "PogS", "Li")) return NaN;
      return pixelsToMm(lateralOffset(p("Li"), p("Prn"), p("PogS")), mmPerPixel);
    }
    case "NASOLABIAL": {
      if (!has("Prn", "Sn", "Ls")) return NaN;
      // الزاوية عند Subnasale بين نقطة قمة الأنف والشفة العليا
      return angleAtVertex(p("Sn"), p("Prn"), p("Ls"));
    }
    case "SADDLE": {
      if (!has("N", "S", "Ar")) return NaN;
      // زاوية السرج N-S-Ar
      return angleAtVertex(p("S"), p("N"), p("Ar"));
    }
    case "ARTICULAR": {
      if (!has("S", "Ar", "Go")) return NaN;
      // زاوية الارتكاز المفصلي S-Ar-Go
      return angleAtVertex(p("Ar"), p("S"), p("Go"));
    }
    case "GONIAL": {
      if (!has("Ar", "Go", "Me")) return NaN;
      // زاوية الفك السفلي Ar-Go-Me
      return angleAtVertex(p("Go"), p("Ar"), p("Me"));
    }
    case "BJORK_SUM": {
      const saddle = measure("SADDLE", L, mmPerPixel);
      const articular = measure("ARTICULAR", L, mmPerPixel);
      const gonial = measure("GONIAL", L, mmPerPixel);
      if (!Number.isFinite(saddle) || !Number.isFinite(articular) || !Number.isFinite(gonial)) return NaN;
      return saddle + articular + gonial;
    }
    case "FH_AB": {
      if (!has("Or", "Po", "A", "B")) return NaN;
      return angleBetween(vec(p("Po"), p("Or")), vec(p("A"), p("B")));
    }
    case "AB_MAND": {
      if (!has("A", "B", "Me", "Go")) return NaN;
      return angleBetween(vec(p("A"), p("B")), vec(p("Go"), p("Me")));
    }
    case "PP_FH": {
      if (!has("ANS", "PNS", "Or", "Po")) return NaN;
      return angleBetween(vec(p("Po"), p("Or")), vec(p("PNS"), p("ANS")));
    }
    case "APDI": {
      const fhab = measure("FH_AB", L, mmPerPixel);
      if (!Number.isFinite(fhab)) return NaN;
      const pp = measure("PP_FH", L, mmPerPixel);
      const ppTilt = pp;
      return fhab + ppTilt;
    }
    case "ODI": {
      const abMand = measure("AB_MAND", L, mmPerPixel);
      if (!Number.isFinite(abMand)) return NaN;
      const pp = measure("PP_FH", L, mmPerPixel);
      const ppTilt = pp;
      return abMand + ppTilt;
    }
    case "CF": {
      const apdi = measure("APDI", L, mmPerPixel);
      const odi = measure("ODI", L, mmPerPixel);
      if (!Number.isFinite(apdi) || !Number.isFinite(odi)) return NaN;
      return apdi + odi;
    }
    case "OVERJET": {
      if (!has("U1", "L1", "OcclA", "OcclP")) return NaN;
      const occ = vec(p("OcclP"), p("OcclA"));
      const len = Math.hypot(occ.x, occ.y);
      if (len === 0) return NaN;
      const dir = { x: occ.x / len, y: occ.y / len };
      const v = vec(p("L1"), p("U1"));
      const proj = v.x * dir.x + v.y * dir.y;
      return pixelsToMm(proj, mmPerPixel);
    }
    case "OVERBITE": {
      if (!has("U1", "L1", "OcclA", "OcclP")) return NaN;
      const occ = vec(p("OcclP"), p("OcclA"));
      const len = Math.hypot(occ.x, occ.y);
      if (len === 0) return NaN;
      const dir = { x: occ.x / len, y: occ.y / len };
      if (dir.x === 0) return NaN;
      const orientation = Math.sign(dir.x);
      const normalDown = { x: -dir.y * orientation, y: dir.x * orientation };
      const v = vec(p("L1"), p("U1"));
      const proj = v.x * normalDown.x + v.y * normalDown.y;
      return pixelsToMm(proj, mmPerPixel);
    }
    case "EXT_INDEX":
      // The tracing studio and this report used different definitions.
      // Preserve the measurement code for historical records pending clinical review.
      return NaN;
    default:
      return NaN;
  }
}

export type MeasurementStatus = "within" | "above" | "below";

/** موضع القيمة من المدى المرجعي — للعرض بالألوان لا للحكم. */
export function interpret(value: number, def: MeasurementDef): MeasurementStatus | null {
  if (!Number.isFinite(value)) return null;
  if (value > def.mean + def.tol) return "above";
  if (value < def.mean - def.tol) return "below";
  return "within";
}

/**
 * تقييم شدة الانحراف بالنجوم كمنصة WebCeph العالمية:
 * - فارغ "": طبيعي ضمن انحراف معياري واحد (<= 1 SD)
 * - نجمة "*": انحراف خفيف (1 to 2 SD)
 * - نجمتان "**": انحراف ملحوظ (2 to 3 SD)
 * - ثلاث نجوم "***": انحراف شديد (> 3 SD)
 */
export function getSeverityStars(value: number | null | undefined, mean: number, sd: number): "" | "*" | "**" | "***" {
  if (value == null || !Number.isFinite(value) || !Number.isFinite(mean) || !Number.isFinite(sd) || sd <= 0) return "";
  const z = Math.abs(value - mean) / sd;
  if (z <= 1.0) return "";
  if (z <= 2.0) return "*";
  if (z <= 3.0) return "**";
  return "***";
}

/**
 * التفسير السريري الفوري التلقائي لكل قياس سيفالومتري (يطابق WebCeph بالعربية والإنجليزية).
 */
export function getClinicalInterpretation(code: string, value: number | null | undefined): { en: string; ar: string } {
  if (value == null || !Number.isFinite(value)) return { en: "—", ar: "—" };

  switch (code) {
    case "SNA":
      if (value > 84) return { en: "Prognathic maxilla", ar: "بروز الفك العلوي" };
      if (value < 80) return { en: "Retrognathic maxilla", ar: "تراجع الفك العلوي" };
      return { en: "Normal A-P position of maxilla", ar: "الموضع السهمي للفك العلوي طبيعي" };
    case "SNB":
      if (value > 82) return { en: "Prognathic mandible", ar: "بروز الفك السفلي" };
      if (value < 78) return { en: "Retrognathic mandible", ar: "تراجع الفك السفلي" };
      return { en: "Normal A-P position of mandible", ar: "الموضع السهمي للفك السفلي طبيعي" };
    case "ANB":
      if (value > 4) return { en: "Skeletal Class II", ar: "صنف هيكلي ثانٍ" };
      if (value < 0) return { en: "Skeletal Class III", ar: "صنف هيكلي ثالث" };
      return { en: "Skeletal Class I", ar: "صنف هيكلي أول" };
    case "BJORK_SUM":
      if (value > 400) return { en: "Hyperdivergent (Clockwise)", ar: "نمط نمو عمودي منفتح (دوران مع عقارب الساعة)" };
      if (value < 390) return { en: "Hypodivergent (Counter-clockwise)", ar: "نمط نمو أفقي منغلق (دوران عكس عقارب الساعة)" };
      return { en: "Normodivergent skeletal pattern", ar: "نمط نمو هيكلي متوازن" };
    case "FMA":
      if (value > 29) return { en: "Hyperdivergent facial pattern", ar: "نمط وجهي منفتح الزاوية (وجه طويل)" };
      if (value < 21) return { en: "Hypodivergent facial pattern", ar: "نمط وجهي منخفض الزاوية (وجه قصير)" };
      return { en: "Normodivergent facial pattern", ar: "نمط وجهي متناسق وطبيعي" };
    case "GONIAL":
      if (value > 127) return { en: "Large gonial angle (Downward growth)", ar: "زاوية فك منفرجة (نمو خلفي هابط)" };
      if (value < 117) return { en: "Small gonial angle (Horizontal growth)", ar: "زاوية فك حادة (نمو أفقي)" };
      return { en: "Normal gonial angle", ar: "زاوية الفك السفلي طبيعية" };
    case "APDI":
      if (value > 90) return { en: "Skeletal Class III", ar: "صنف هيكلي ثالث (APDI مرتفع)" };
      if (value < 82) return { en: "Skeletal Class II", ar: "صنف هيكلي ثانٍ (APDI منخفض)" };
      return { en: "Normal APDI", ar: "مؤشر APDI طبيعي (صنف أول)" };
    case "ODI":
      if (value > 79) return { en: "Deep bite tendency", ar: "ميل لعضة عميقة (ODI مرتفع)" };
      if (value < 67) return { en: "Open bite tendency", ar: "ميل لعضة مفتوحة (ODI منخفض)" };
      return { en: "Normal ODI", ar: "مؤشر عمق العضة ODI طبيعي" };
    case "CF":
      if (value > 166) return { en: "High CF (Class III / Deep bite)", ar: "عامل دمج مرتفع (ميل لعضة عميقة / صنف ثالث)" };
      if (value < 152) return { en: "Low CF (Class II / Open bite)", ar: "عامل دمج منخفض (ميل لعضة مفتوحة / صنف ثانٍ)" };
      return { en: "Normal combination factor value", ar: "عامل الدمج CF متوازن وطبيعي" };
    case "FH_AB":
      if (value > 84) return { en: "Skeletal Class III", ar: "صنف هيكلي ثالث" };
      if (value < 78) return { en: "Skeletal Class II", ar: "صنف هيكلي ثانٍ" };
      return { en: "Normal FH to AB relationship", ar: "علاقة AB طبيعية بالنسبة لمستوى فرانكفورت" };
    case "AB_MAND":
      if (value > 72) return { en: "Steep AB to mandibular plane", ar: "زاوية AB منفرجة مع مستوى الفك" };
      if (value < 66) return { en: "Flat AB to mandibular plane", ar: "زاوية AB حادة مع مستوى الفك" };
      return { en: "Normal AB to mand. plane angle", ar: "زاوية AB طبيعية مع مستوى الفك" };
    case "WITS":
      if (value > 1) return { en: "Skeletal Class II", ar: "صنف هيكلي ثانٍ" };
      if (value < -3) return { en: "Skeletal Class III", ar: "صنف هيكلي ثالث" };
      return { en: "Skeletal Class I", ar: "صنف هيكلي أول" };
    case "OVERJET":
      if (value > 4) return { en: "Increased overjet", ar: "بروز قواطع أفقي متزايد" };
      if (value < 0) return { en: "Reverse overjet (Crossbite)", ar: "عضة معكوسة أمامية" };
      if (value < 1) return { en: "Edge-to-edge incisal relation", ar: "عضة حدية (Edge-to-edge)" };
      return { en: "Normal overjet", ar: "بروز القواطع الأفقي طبيعي" };
    case "OVERBITE":
      if (value > 4) return { en: "Deep overbite", ar: "تغطية قاطعية عميقة (Deep bite)" };
      if (value < 0) return { en: "Anterior open bite", ar: "عضة مفتوحة أمامية" };
      if (value < 1) return { en: "Reduced overbite", ar: "تغطية قاطعية منخفضة" };
      return { en: "Normal overbite", ar: "التغطية القاطعية العمودية طبيعية" };
    case "IMPA":
      if (value > 95) return { en: "Proclined lower incisor", ar: "بروز القاطع السفلي نحو الشفة" };
      if (value < 85) return { en: "Retroclined lower incisor", ar: "تراجع القاطع السفلي نحو اللسان" };
      return { en: "Normal lower incisor inclination", ar: "ميل القاطع السفلي طبيعي ومتوازن" };
    case "U1SN":
      if (value > 109) return { en: "Proclined upper incisor", ar: "بروز القاطع العلوي نحو الشفة" };
      if (value < 99) return { en: "Retroclined upper incisor", ar: "تراجع القاطع العلوي نحو الحنك" };
      return { en: "Normal upper incisor inclination", ar: "ميل القاطع العلوي طبيعي" };
    case "INTER":
      if (value > 136) return { en: "Uprighted interincisal angle", ar: "زاوية قاطعية مستقيمة/قواطع متراجعة" };
      if (value < 124) return { en: "Bimaxillary protrusion tendency", ar: "ميل للبروز الثنائي للقواطع" };
      return { en: "Normal interincisal angle", ar: "الزاوية القاطعية طبيعية ومتناسقة" };
    case "E_LINE_UL":
      if (value > -2) return { en: "Protruded upper lip", ar: "بروز الشفة العليا بالنسبة لخط ريكتس" };
      if (value < -6) return { en: "Retruded upper lip", ar: "تراجع الشفة العليا عن خط ريكتس" };
      return { en: "Normal upper lip", ar: "موضع الشفة العليا متناسق مع خط ريكتس" };
    case "E_LINE_LL":
      if (value > 0) return { en: "Protruded lower lip", ar: "بروز الشفة السفلى أمام خط ريكتس" };
      if (value < -4) return { en: "Retruded lower lip", ar: "تراجع الشفة السفلى عن خط ريكتس" };
      return { en: "Normal lower lip", ar: "موضع الشفة السفلى متناسق مع خط ريكتس" };
    case "NASOLABIAL":
      if (value > 110) return { en: "Retruded lip / Obtuse angle", ar: "تراجع الشفة العليا / زاوية منفرجة" };
      if (value < 94) return { en: "Protruded lip / Acute angle", ar: "بروز الشفة العليا / زاوية حادة" };
      return { en: "Normal nasolabial angle", ar: "الزاوية الأنفية الشفوية طبيعية ومتوازنة" };
    case "EXT_INDEX":
      return { en: "Pending clinical review", ar: "بانتظار مراجعة الطبيب" };
    case "A_NPERP":
      if (value > 2) return { en: "Protruded maxilla", ar: "بروز الفك العلوي أمام عمود N" };
      if (value < -1) return { en: "Retruded maxilla", ar: "تراجع الفك العلوي خلف عمود N" };
      return { en: "Normal A-P position of maxilla", ar: "موضع الفك العلوي طبيعي" };
    case "POG_NPERP":
      if (value > 0) return { en: "Protruded chin", ar: "بروز الذقن أمام عمود N" };
      if (value < -4) return { en: "Retruded chin", ar: "تراجع الذقن خلف عمود N" };
      return { en: "Normal A-P position of chin", ar: "موضع الذقن طبيعي" };
    default:
      return { en: "Normal range", ar: "ضمن الحدود الطبيعية" };
  }
}

export interface MeasurementResult {
  code: string;
  ar: string;
  en: string;
  unit: string;
  group: MeasurementGroup;
  schools: CephSchool[];
  value: number | null;
  display: string;
  mean: number;
  tol: number;
  status: MeasurementStatus | null;
  severityStars?: "" | "*" | "**" | "***";
  interpretationEn?: string;
  interpretationAr?: string;
  source: string;
  note?: string;
}

/** كل القياسات دفعةً واحدة — جداول الشاشة الحية ولقطة الاعتماد على السواء. */
export function computeAll(L: LandmarkMap, mmPerPixel: number): MeasurementResult[] {
  return MEASUREMENTS.map((def) => {
    const value = measure(def.code, L, mmPerPixel);
    const ok = Number.isFinite(value);
    const valRounded = ok ? round1(value) : null;
    const interp = getClinicalInterpretation(def.code, valRounded);
    return {
      code: def.code,
      ar: def.ar,
      en: def.en,
      unit: def.unit,
      group: def.group,
      schools: def.schools,
      value: valRounded,
      display: ok ? String(valRounded) : "—",
      mean: def.mean,
      tol: def.tol,
      status: interpret(value, def),
      severityStars: getSeverityStars(valRounded, def.mean, def.tol),
      interpretationEn: interp.en,
      interpretationAr: interp.ar,
      source: def.source,
      note: def.note,
    };
  });
}

/** القياسات التي ما زال ناقصها معلمًا — تُعرض دليلًا للطبيب قبل الاعتماد. */
export function missingFor(code: string, L: LandmarkMap): LandmarkCode[] {
  const def = MEASUREMENTS.find((m) => m.code === code);
  if (!def) return [];
  return def.needs.filter((c) => L[c] == null);
}

/* ─────────────────────────── خلاصة الحالة ─────────────────────────── */

export interface CephSummary {
  /** الصنف الهيكلي من ANB — والمقصود به العلاقة لا التشخيص. */
  skeletal: string;
  /** اتجاه النمو العمودي من FMA وSN-GoGn. */
  vertical: string;
}

/**
 * خلاصة أولية تُعرض تحت الجدول — **قراءة أرقام لا تشخيص**.
 *
 * الحدود هي المتعارفة في الأدبيات (ANB: ٠–٤ صنف أول، فوقها نحو ثانٍ، وتحته نحو
 * ثالث)، وهي نفسها وسيلةُ عيّنات: تُقرأ مع الظاهر السريري لا وحدها. والنصّ يقول
 * «نحو» لا «هو» — لأن العكس يوهم أن البرنامج أشخّص.
 */
export function summarize(results: MeasurementResult[]): CephSummary {
  const anb = results.find((r) => r.code === "ANB")?.value ?? null;
  const fma = results.find((r) => r.code === "FMA")?.value ?? null;
  const sngogn = results.find((r) => r.code === "SNGOGN")?.value ?? null;

  let skeletal = "— أكمل قياس ANB —";
  if (anb != null && Number.isFinite(anb)) {
    if (anb > 4) skeletal = "نحو علاقة هيكلية صنف ثانٍ (ANB أكبر من المعدل)";
    else if (anb < 0) skeletal = "نحو علاقة هيكلية صنف ثالث (ANB سالب)";
    else skeletal = "علاقة هيكلية صنف أول تقريبًا (ANB داخل المدى)";
  }

  let vertical = "— أكمل قياس FMA —";
  if (fma != null && Number.isFinite(fma) && sngogn != null && Number.isFinite(sngogn)) {
    if (fma > 31 || sngogn > 39) vertical = "نموّ عمودي مائل للأفقي (زاوية الفك مفتوحة)";
    else if (fma < 19 || sngogn < 27) vertical = "نموّ عمودي مائل للعمقي (زاوية الفك مغمدة)";
    else vertical = "نموّ عمودي متوازن تقريبًا";
  }

  return { skeletal, vertical };
}

/* ─────────────────── النظام المرجعي والتشخيص المقترح ─────────────────── */

/** قيمة مرجعية من مجموعة معتمدة: متوسط وانحراف معياري. */
export interface RefValue {
  mean: number;
  sd: number;
}

/** خريطة رمز القياس → قيمته المرجعية في المجموعة المختارة للدراسة. */
export type RefMap = Record<string, RefValue>;

/**
 * الدرجة المعيارية Z = (القيمة − المتوسط) / الانحراف المعياري.
 *
 * تعيد null إن كان أيّ طرفٍ غير منطقي أو الانحراف صفريًا — لا رقمًا زوّارًا.
 */
export function zScore(value: number, ref: RefValue): number | null {
  if (!Number.isFinite(value) || !Number.isFinite(ref.mean)) return null;
  if (!Number.isFinite(ref.sd) || ref.sd <= 0) return null;
  return (value - ref.mean) / ref.sd;
}

export type RefSeverity = "within" | "mild" | "marked";

export interface RefReading {
  z: number;
  severity: RefSeverity;
  /** وصف عربي صريح — اللون مساعدةٌ لا الحامل الوحيد للمعنى. */
  label: string;
}

/**
 * تصنيف القراءة على المجموعة المرجعية: داخل المدى (|Z| ≤ ١)، ميلٌ بسيط
 * (١–٢ انحراف)، أو بوضوح (أكثر من انحرافين). قراءةُ عرضٍ لا حكمٌ سريري.
 */
export function classifyZ(z: number | null): RefReading | null {
  if (z == null || !Number.isFinite(z)) return null;
  const a = Math.abs(z);
  if (a <= 1) return { z, severity: "within", label: "داخل المدى المرجعي" };
  if (z > 0) {
    return a <= 2
      ? { z, severity: "mild", label: "أعلى من المتوسط بقليل" }
      : { z, severity: "marked", label: "أعلى من المتوسط بوضوح" };
  }
  return a <= 2
    ? { z, severity: "mild", label: "أدنى من المتوسط بقليل" }
    : { z, severity: "marked", label: "أدنى من المتوسط بوضوح" };
}

/** صف جدول مُغنّى بالقيم المرجعية للدراسة إن وُجدت. */
export interface EnrichedMeasurement extends MeasurementResult {
  refMean: number | null;
  refSd: number | null;
  diff: number | null;
  z: number | null;
  refLabel: string | null;
  refSeverity: RefSeverity | null;
}

/**
 * يغنّي نتائج الحساب بالمجموعة المرجعية المختارة — وما لم يوجد رمزٌ في
 * المجموعة عاد إلى المعدل المدمج في التعريف نفسه، فلا يبقى صفٌّ بلا مرجع.
 */
export function enrichWithRefs(
  results: MeasurementResult[],
  refs: RefMap | null,
): EnrichedMeasurement[] {
  return results.map((r) => {
    const ref = refs?.[r.code];
    const mean = ref ? ref.mean : r.mean;
    const sd = ref ? ref.sd : r.tol;
    if (r.value == null || !Number.isFinite(mean) || !Number.isFinite(sd) || sd <= 0) {
      return { ...r, refMean: ref ? ref.mean : r.mean, refSd: ref ? ref.sd : r.tol, diff: null, z: null, refLabel: null, refSeverity: null };
    }
    const reading = classifyZ(zScore(r.value, { mean, sd }));
    return {
      ...r,
      refMean: mean,
      refSd: sd,
      diff: Math.round((r.value - mean) * 10) / 10,
      z: reading ? Math.round(reading.z * 100) / 100 : null,
      refLabel: reading?.label ?? null,
      refSeverity: reading?.severity ?? null,
    };
  });
}

/** اقتراح تشخيصي منظم — قراءةُ أرقامٍ يقترحها النظام ويحرّرها الطبيب ويعتمدها. */
export interface DiagnosisSuggestion {
  skeletal: string;
  dental: string;
  softTissue: string;
}

/**
 * صياغة اقتراح أولي من القياسات المكتملة — **مقترحٌ موسوم لا تشخيص**، والاعتماد
 * عملُ الطبيب في شاشة التحرير. حدوده من ANB وFMA وSN-GoGn والقواطع، وما لا
 * تكتمل معالمه يقول عنه الصدق: غير متاح.
 */
export function suggestDiagnosis(results: MeasurementResult[]): DiagnosisSuggestion {
  const get = (code: string): number | null => results.find((r) => r.code === code)?.value ?? null;
  const summary = summarize(results);

  const parts: string[] = [];
  const u1 = get("U1NA_A");
  if (u1 != null && Number.isFinite(u1)) {
    if (u1 > 27) parts.push("القاطع العلوي مائل للأمام (U1-NA أعلى من المدى)");
    else if (u1 < 17) parts.push("القاطع العلوي مائل للخلف (U1-NA أدنى من المدى)");
    else parts.push("ميل القاطع العلوي داخل المدى تقريبًا");
  }
  const l1 = get("L1NB_A");
  if (l1 != null && Number.isFinite(l1)) {
    if (l1 > 31) parts.push("القاطع السفلي مائل للأمام (L1-NB أعلى من المدى)");
    else if (l1 < 19) parts.push("القاطع السفلي مائل للخلف (L1-NB أدنى من المدى)");
    else parts.push("ميل القاطع السفلي داخل المدى تقريبًا");
  }

  const stParts: string[] = [];
  const naso = get("NASOLABIAL");
  if (naso != null && Number.isFinite(naso)) {
    if (naso < 94) stParts.push(`زاوية أنفية شفوية حادة (${naso}°) تدل على بروز شفة عليا أو هبوط ذروة الأنف`);
    else if (naso > 110) stParts.push(`زاوية أنفية شفوية منفرجة (${naso}°) تدل على تراجع الشفة العليا`);
    else stParts.push(`زاوية أنفية شفوية متوازنة (${naso}°)`);
  }
  const eUl = get("E_LINE_UL");
  const eLl = get("E_LINE_LL");
  if (eUl != null && Number.isFinite(eUl)) {
    stParts.push(`الشفة العليا: ${eUl > -2 ? "بارزة بالنسبة لخط ريكتس" : eUl < -6 ? "متراجعة عن خط ريكتس" : "متوازنة مع خط ريكتس"} (${eUl} مم)`);
  }
  if (eLl != null && Number.isFinite(eLl)) {
    stParts.push(`الشفة السفلى: ${eLl > 0 ? "بارزة أمام خط ريكتس" : eLl < -4 ? "متراجعة عن خط ريكتس" : "متوازنة مع خط ريكتس"} (${eLl} مم)`);
  }

  return {
    skeletal: `${summary.skeletal} · ${summary.vertical}`,
    dental: parts.length > 0 ? parts.join(" · ") : "— أكمل قياسات القواطع ليصدر اقتراح الأسنان —",
    softTissue: stParts.length > 0
      ? stParts.join(" · ")
      : "لم تُوضع معالم الأنسجة الرخوة بعد — هذا القسم غير متاح في هذه المرحلة.",
  };
}

/* ─────────────────── محرك التشخيص واقتراح المعالم الذكي ─────────────────── */

export interface CephExpertDiagnosis {
  sagittalSkeletal: {
    classification: "Class I" | "Class II div 1" | "Class II div 2" | "Class III" | "Indeterminate";
    severity: "normal" | "mild" | "moderate" | "severe";
    descriptionAr: string;
    detailsAr: string[];
    maxilla: "normal" | "prognathic" | "retrognathic";
    mandible: "normal" | "prognathic" | "retrognathic";
  };
  verticalSkeletal: {
    pattern: "Normodivergent" | "Hyperdivergent" | "Hypodivergent" | "Indeterminate";
    descriptionAr: string;
    detailsAr: string[];
    growthTendencyAr: string;
  };
  dentalAnalysis: {
    descriptionAr: string;
    detailsAr: string[];
    upperIncisor: "normal" | "proclined" | "retroclined";
    lowerIncisor: "normal" | "proclined" | "retroclined";
    compensationAr: string;
    interincisalAr: string;
  };
  aestheticProfile: {
    profileTypeAr: string;
    lipCompetenceAr: string;
    nasolabialAr: string;
    eLineAr: string;
    summaryAr: string;
  };
  treatmentRecommendations: {
    extractionDecision: "non-extraction" | "borderline" | "extraction-indicated" | "not-specified";
    extractionRationaleAr: string;
    growthModification: boolean;
    growthModificationAr?: string;
    expansion: boolean;
    expansionAr?: string;
    anchorageOrTADs: boolean;
    anchorageOrTADsAr?: string;
    orthognathicSurgery: boolean;
    orthognathicSurgeryAr?: string;
    narrativePlanAr: string;
  };
  formatted: {
    skeletal: string;
    dental: string;
    softTissue: string;
    finalDx: string;
    recommendationsText: string;
  };
}

/**
 * محرك التوليد التشخيصي التقويمي الشامل الخالص.
 *
 * يصنف بدقة وبناءً على كافة المعايير السيفالومترية المعتمدة (Steiner, Tweed,
 * Downs, McNamara, Ricketts, Holdaway):
 * - الهيكل السهمي (Class I, Class II div 1/2, Class III) ومصدر الخلل الفكي
 * - الهيكل العمودي واتجاه النمو (Hyperdivergent / Hypodivergent / Normodivergent)
 * - موضع القواطع والتعويض السني السنخي (Dentoalveolar Compensation)
 * - بروفايل الأنسجة الرخوة وخط ريكتس والزاوية الأنفية الشفوية
 * - توصيات خطة العلاج الموجهة (القلع، أجهزة النمو، التوسيع، الزرعات العظمية TADs، الجراحة)
 */
export function generateCephExpertDiagnosis(
  results: MeasurementResult[],
  patientInfo?: { age?: number; gender?: string },
): CephExpertDiagnosis {
  const get = (code: string): number | null => results.find((r) => r.code === code)?.value ?? null;

  // 1. التحليل الهيكلي السهمي
  const anb = get("ANB");
  const wits = get("WITS");
  const sna = get("SNA");
  const snb = get("SNB");
  const conv = get("CONV");
  const convAngle = get("CONV_ANGLE");
  const abPlane = get("AB_PLANE");
  const u1naA = get("U1NA_A");
  const u1sn = get("U1SN");

  let maxilla: "normal" | "prognathic" | "retrognathic" = "normal";
  if (sna != null) {
    if (sna > 84) maxilla = "prognathic";
    else if (sna < 80) maxilla = "retrognathic";
  }

  let mandible: "normal" | "prognathic" | "retrognathic" = "normal";
  if (snb != null) {
    if (snb > 82) mandible = "prognathic";
    else if (snb < 78) mandible = "retrognathic";
  }

  let classification: "Class I" | "Class II div 1" | "Class II div 2" | "Class III" | "Indeterminate" = "Indeterminate";
  let severity: "normal" | "mild" | "moderate" | "severe" = "normal";
  let sagittalDesc = "تعذر تحديد العلاقة الهيكلية السهمية بدقة";
  const sagittalDetails: string[] = [];

  if (sna != null) {
    sagittalDetails.push(
      maxilla === "prognathic"
        ? `بروز عظمي للفك العلوي (SNA = ${sna}°)`
        : maxilla === "retrognathic"
        ? `تراجع عظمي للفك العلوي (SNA = ${sna}°)`
        : `الفك العلوي متوضع طبيعيًا سهميًا (SNA = ${sna}°)`,
    );
  }
  if (snb != null) {
    sagittalDetails.push(
      mandible === "prognathic"
        ? `تقدم عظمي للفك السفلي (SNB = ${snb}°)`
        : mandible === "retrognathic"
        ? `تراجع عظمي للفك السفلي (SNB = ${snb}°)`
        : `الفك السفلي متوضع طبيعيًا سهميًا (SNB = ${snb}°)`,
    );
  }

  if (anb != null) {
    if (anb > 4) {
      const isRetroUpper = (u1naA != null && u1naA < 17) || (u1sn != null && u1sn < 99);
      classification = isRetroUpper ? "Class II div 2" : "Class II div 1";
      severity = anb <= 6 ? "mild" : anb <= 8.5 ? "moderate" : "severe";
      sagittalDesc = classification === "Class II div 2"
        ? `علاقة هيكلية صنف ثانٍ نموذج 2 (Class II div 2) — ANB = ${anb}°`
        : `علاقة هيكلية صنف ثانٍ نموذج 1 (Class II div 1) — ANB = ${anb}°`;
      sagittalDetails.push(`فارق ANB مرتفع (${anb}°) يشير لتقدم نسبي في الفك العلوي أو تراجع الفك السفلي`);
    } else if (anb < 0) {
      classification = "Class III";
      severity = anb >= -2 ? "mild" : anb >= -4.5 ? "moderate" : "severe";
      sagittalDesc = `علاقة هيكلية صنف ثالث (Class III) — ANB = ${anb}°`;
      sagittalDetails.push(`فارق ANB سالب (${anb}°) يشير لتقدم الفك السفلي أو قصور الفك العلوي`);
    } else {
      classification = "Class I";
      severity = "normal";
      sagittalDesc = `علاقة هيكلية متوازنة صنف أول (Class I) — ANB = ${anb}°`;
      sagittalDetails.push(`فارق ANB ضمن المدى الطبيعي (${anb}°)`);
    }
  } else if (wits != null) {
    if (wits > 1.5) {
      classification = "Class II div 1";
      severity = wits <= 4 ? "mild" : "moderate";
      sagittalDesc = `علاقة هيكلية صنف ثانٍ على مستوى الإطباق (Wits = ${wits} mm)`;
    } else if (wits < -3) {
      classification = "Class III";
      severity = wits >= -5 ? "mild" : "moderate";
      sagittalDesc = `علاقة هيكلية صنف ثالث على مستوى الإطباق (Wits = ${wits} mm)`;
    } else {
      classification = "Class I";
      severity = "normal";
      sagittalDesc = `علاقة هيكلية صنف أول على مستوى الإطباق (Wits = ${wits} mm)`;
    }
  }

  if (conv != null) {
    sagittalDetails.push(
      conv > 2 ? `تحدب وجهي متزايد أمام خط NPog (+${conv} مم)` : conv < -2 ? `تقعر وجهي خلف خط NPog (${conv} مم)` : `تحدب وجهي طبيعي (${conv} مم)`,
    );
  }

  // 2. التحليل الهيكلي العمودي
  const fma = get("FMA");
  const sngogn = get("SNGOGN");
  const jarabak = get("JARABAK");
  const yaxis = get("YAXIS");
  const lafh = get("LAFH");

  let hyperScore = 0;
  let hypoScore = 0;
  if (fma != null) { if (fma > 28) hyperScore += 2; else if (fma < 22) hypoScore += 2; }
  if (sngogn != null) { if (sngogn > 37) hyperScore += 2; else if (sngogn < 27) hypoScore += 2; }
  if (jarabak != null) { if (jarabak < 62) hyperScore += 2; else if (jarabak > 68) hypoScore += 2; }
  if (yaxis != null) { if (yaxis > 71) hyperScore += 1; else if (yaxis < 63) hypoScore += 1; }
  if (lafh != null) { if (lafh > 58) hyperScore += 1; else if (lafh < 52) hypoScore += 1; }
  const bjorkSum = get("BJORK_SUM");
  if (bjorkSum != null) {
    if (bjorkSum > 402) hyperScore += 3;
    else if (bjorkSum < 390) hypoScore += 3;
  }

  let verticalPattern: "Normodivergent" | "Hyperdivergent" | "Hypodivergent" | "Indeterminate" = "Indeterminate";
  let verticalDesc = "نمو عمودي متوازن";
  let growthTendency = "نمط نمو عمودي متناسق ومتوازن (Mesofacial)";
  const verticalDetails: string[] = [];

  if (hyperScore >= 2 && hyperScore > hypoScore) {
    verticalPattern = "Hyperdivergent";
    verticalDesc = "نمط نمو عمودي منفتح (Hyperdivergent / High Angle)";
    growthTendency = "نمو عمودي مائل للاتجاه العمودي مع زاوية فكية مفتوحة وميل لانفتاح العضة وضعف العضلات الماضغة";
    verticalDetails.push("زاوية مستوى الفك السفلي مفتوحة تزيد من ميلان الوجه الطويل (Dolichofacial)");
  } else if (hypoScore >= 2 && hypoScore > hyperScore) {
    verticalPattern = "Hypodivergent";
    verticalDesc = "نمط نمو أفقي منغلق (Hypodivergent / Low Angle)";
    growthTendency = "نمو أفقي مائل للاتجاه الأفقي مع زاوية فكية مغمدة وميل للعضة العميقة وقوة عضلية ماضغة";
    verticalDetails.push("زاوية مستوى الفك السفلي مغلقة تزيد من نمط الوجه القصير (Brachyfacial)");
  } else if (fma != null || sngogn != null || bjorkSum != null) {
    verticalPattern = "Normodivergent";
    verticalDesc = "نمط نمو عمودي متوازن (Normodivergent / Normal Angle)";
    growthTendency = "تناسق عمودي متوازن بين ارتفاع الوجه الأمامي والخلفي";
  }

  if (fma != null) verticalDetails.push(`FMA = ${fma}° (المعدل 25°±3°)`);
  if (sngogn != null) verticalDetails.push(`SN-GoGn = ${sngogn}° (المعدل 32°±5°)`);
  if (jarabak != null) verticalDetails.push(`نسبة جاراك = ${jarabak}% (المعدل 65%±5%)`);
  if (bjorkSum != null) {
    verticalDetails.push(
      bjorkSum > 402
        ? `مجموع مضلع بيورك مرتفع (${bjorkSum}° — المعدل 396°±6°) يشير لدوران الفك باتجاه عقارب الساعة (Clockwise / Open bite)`
        : bjorkSum < 390
        ? `مجموع مضلع بيورك منخفض (${bjorkSum}° — المعدل 396°±6°) يشير لدوران الفك عكس اتجاه عقارب الساعة (Counter-clockwise / Deep bite)`
        : `مجموع مضلع بيورك متوازن (${bjorkSum}° — المعدل 396°±6°) يؤكد نمط النمو الحيادي المتناسق`,
    );
  }

  // 3. التحليل السني والتعويض
  const l1nbA = get("L1NB_A");
  const impa = get("IMPA");
  const inter = get("INTER");
  const u1Apog = get("U1_APOG");

  let upperIncisor: "normal" | "proclined" | "retroclined" = "normal";
  if (u1naA != null) {
    if (u1naA > 27) upperIncisor = "proclined";
    else if (u1naA < 17) upperIncisor = "retroclined";
  } else if (u1sn != null) {
    if (u1sn > 109) upperIncisor = "proclined";
    else if (u1sn < 99) upperIncisor = "retroclined";
  }

  let lowerIncisor: "normal" | "proclined" | "retroclined" = "normal";
  if (impa != null) {
    if (impa > 95) lowerIncisor = "proclined";
    else if (impa < 85) lowerIncisor = "retroclined";
  } else if (l1nbA != null) {
    if (l1nbA > 31) lowerIncisor = "proclined";
    else if (l1nbA < 19) lowerIncisor = "retroclined";
  }

  const dentalDetails: string[] = [];
  dentalDetails.push(
    upperIncisor === "proclined"
      ? `القاطع العلوي مائل للأمام بشكل ملحوظ (U1-NA = ${u1naA ?? "—"}°)`
      : upperIncisor === "retroclined"
      ? `القاطع العلوي مائل للخلف وللحنك (U1-NA = ${u1naA ?? "—"}°)`
      : `ميل القاطع العلوي متناسق (U1-NA = ${u1naA ?? "—"}°)`,
  );
  dentalDetails.push(
    lowerIncisor === "proclined"
      ? `القاطع السفلي مائل للشفة (IMPA = ${impa ?? "—"}°)`
      : lowerIncisor === "retroclined"
      ? `القاطع السفلي مائل للخلف وللسان (IMPA = ${impa ?? "—"}°)`
      : `ميل القاطع السفلي متناسق (IMPA = ${impa ?? "—"}°)`,
  );

  let interincisalAr = "الزاوية القاطعية ضمن المدى المتناسق";
  if (inter != null) {
    if (inter < 124) {
      interincisalAr = `الزاوية القاطعية حادة (${inter}°) تدل على بروز قاطعي ثنائي متبادل (Bimaxillary Proclination)`;
    } else if (inter > 136) {
      interincisalAr = `الزاوية القاطعية منفرجة (${inter}°) تدل على استقامة أو ارتداد القواطع العلوية والسفلية`;
    }
    dentalDetails.push(interincisalAr);
  }

  let compensationAr = "لا يوجد تعويض سني سنخي حرج ملحوظ";
  if (classification === "Class III" && (upperIncisor === "proclined" || lowerIncisor === "retroclined")) {
    compensationAr = "تعويض سني سنخي للصنف الثالث: بروز معاوض في القواطع العلوية وارتداد في السفلية لتغطية التراجع الهيكلي";
  } else if (classification.startsWith("Class II") && lowerIncisor === "proclined") {
    compensationAr = "تعويض سني سنخي للصنف الثاني: ميل شفوي معاوض في القواطع السفلية للوصول نحو القواطع العلوية";
  }

  // 4. تحليل الأنسجة الرخوة والبروفايل
  const eUl = get("E_LINE_UL");
  const eLl = get("E_LINE_LL");
  const naso = get("NASOLABIAL");

  let profileTypeAr = "مستقيم ومتناسق";
  if (conv != null) {
    if (conv > 2) profileTypeAr = "بروفايل وجهي محدب (Convex)";
    else if (conv < -2) profileTypeAr = "بروفايل وجهي مقعر (Concave)";
    else profileTypeAr = "بروفايل وجهي مستقيم (Orthognathic / Straight)";
  } else if (classification.startsWith("Class II")) {
    profileTypeAr = "بروفايل وجهي محدب";
  } else if (classification === "Class III") {
    profileTypeAr = "بروفايل وجهي مقعر";
  }

  let nasolabialAr = "الزاوية الأنفية الشفوية غير مقاسة بعد";
  if (naso != null) {
    if (naso < 94) nasolabialAr = `زاوية أنفية شفوية حادة (${naso}°) تدل على بروز الشفة العليا أو انخفاض ذروة الأنف`;
    else if (naso > 110) nasolabialAr = `زاوية أنفية شفوية منفرجة (${naso}°) تدل على تراجع الشفة العليا`;
    else nasolabialAr = `زاوية أنفية شفوية متوازنة (${naso}°)`;
  }

  let eLineAr = "خط ريكتس الجمالي غير مقاس بعد";
  if (eUl != null && eLl != null) {
    eLineAr = `الشفة العليا: ${eUl > -2 ? "بارزة" : eUl < -6 ? "متراجعة" : "متناسقة"} (${eUl} مم) · الشفة السفلى: ${eLl > 0 ? "بارزة" : eLl < -4 ? "متراجعة" : "متناسقة"} (${eLl} مم)`;
  }

  const lipCompetenceAr = (eUl != null && eUl > 0) || (eLl != null && eLl > 1)
    ? "بروز شريطي وبروفايل شفوي مندفع يستدعي مراجعة إغلاق الشفاه العفوي (Incompetent lips tendency)"
    : "انطباق شفوي متوازن ومظهر بروفايلي طبيعي";

  const softTissueSummary = `${profileTypeAr} · ${nasolabialAr} · ${eLineAr}`;

  // 5. توصيات خطة العلاج الموجهة
  const age = patientInfo?.age;
  const completeInputs = typeof age === "number" && Number.isFinite(age) && age > 0 && MEASUREMENTS.every(def =>
    def.code === "EXT_INDEX" || Number.isFinite(get(def.code)));
  const isGrowing = completeInputs && age < 15;
  const isAdult = completeInputs && age >= 18;

  let growthModification = false;
  let growthModificationAr: string | undefined;
  if (isGrowing) {
    if (classification.startsWith("Class II") && mandible === "retrognathic") {
      growthModification = true;
      growthModificationAr = "تعديل نمو وظيفي (Functional Appliances مثل Twin Block أو Herbst) لتحفيز النمو السهمي للفك السفلي قبل اكتمال طفرة النمو.";
    } else if (classification === "Class III" && maxilla === "retrognathic") {
      growthModification = true;
      growthModificationAr = "تعديل نمو الفك العلوي (قناع شد وجه عكسي Facemask مع توسيع حنكي سريع RPE) لتقديم الفك العلوي سهميًا.";
    }
  }

  let expansion = false;
  let expansionAr: string | undefined;
  if (completeInputs && (verticalPattern === "Hypodivergent" || classification === "Class III" || classification === "Class II div 2")) {
    expansion = true;
    expansionAr = "توسيع هيكلي أو سنخي للفك العلوي (RPE / Quad-Helix) لتحسين التناسق العرضي وتأمين مسافات لتسوية الأسنان.";
  }

  let anchorageOrTADs = false;
  let anchorageOrTADsAr: string | undefined;
  if (completeInputs && (verticalPattern === "Hyperdivergent" || (upperIncisor === "proclined" && lowerIncisor === "proclined"))) {
    anchorageOrTADs = true;
    anchorageOrTADsAr = "استخدام زرعات تقويمية مؤقتة (TADs) كإرساء هيكلي مطلق لإرجاع القواطع دون فقدان المسافة الخلفية، أو لإغراس الطواحين لضبط البعد العمودي.";
  }

  let orthognathicSurgery = false;
  let orthognathicSurgeryAr: string | undefined;
  if (isAdult && severity === "severe") {
    orthognathicSurgery = true;
    orthognathicSurgeryAr = "استطباب جراحة تقويمية للفكين (Orthognathic Surgery): تقويم تمهيدي جراحي لفك التعويضات (Decompensation) متبوع بجراحة فكين (Le Fort I / BSSO).";
  }

  const extractionDecision = "not-specified";
  const extractionRationaleAr = "قرار القلع يتطلب تقييم الطبيب للحالة والفحص السريري.";

  const recommendationsParts: string[] = [];
  recommendationsParts.push(`• قرار القلع: ${extractionRationaleAr}`);
  if (growthModificationAr) recommendationsParts.push(`• تعديل النمو: ${growthModificationAr}`);
  if (expansionAr) recommendationsParts.push(`• التوسيع: ${expansionAr}`);
  if (anchorageOrTADsAr) recommendationsParts.push(`• التثبيت والإرساء: ${anchorageOrTADsAr}`);
  if (orthognathicSurgeryAr) recommendationsParts.push(`• الجراحة التقويمية: ${orthognathicSurgeryAr}`);

  const narrativePlanAr = completeInputs ? recommendationsParts.join("\n")
    : "البيانات السيفالومترية أو العمر غير مكتملين. تبقى خطة العلاج وقرار القلع لمراجعة الطبيب.";

  const formattedFinalDx = `${sagittalDesc} · ${verticalDesc} · ${profileTypeAr}`;

  return {
    sagittalSkeletal: {
      classification,
      severity,
      descriptionAr: sagittalDesc,
      detailsAr: sagittalDetails,
      maxilla,
      mandible,
    },
    verticalSkeletal: {
      pattern: verticalPattern,
      descriptionAr: verticalDesc,
      detailsAr: verticalDetails,
      growthTendencyAr: growthTendency,
    },
    dentalAnalysis: {
      descriptionAr: dentalDetails.join(" · "),
      detailsAr: dentalDetails,
      upperIncisor,
      lowerIncisor,
      compensationAr,
      interincisalAr,
    },
    aestheticProfile: {
      profileTypeAr,
      lipCompetenceAr,
      nasolabialAr,
      eLineAr,
      summaryAr: softTissueSummary,
    },
    treatmentRecommendations: {
      extractionDecision,
      extractionRationaleAr,
      growthModification,
      growthModificationAr,
      expansion,
      expansionAr,
      anchorageOrTADs,
      anchorageOrTADsAr,
      orthognathicSurgery,
      orthognathicSurgeryAr,
      narrativePlanAr,
    },
    formatted: {
      skeletal: `${sagittalDesc} · ${verticalDesc}`,
      dental: `${dentalDetails.join(" · ")}${compensationAr ? ` · ${compensationAr}` : ""}`,
      softTissue: softTissueSummary,
      finalDx: formattedFinalDx,
      recommendationsText: narrativePlanAr,
    },
  };
}

/**
 * اقتراح المعالم التشريحية بناءً على أبعاد الصورة والمعالم الموضوعة مسبقًا.
 *
 * يعتمد على النسب التشريحية القياسية للشععة السيفالومترية الرأسية الجانبية
 * (الوجه يتجه يمينًا +x والأسفل +y). إذا كانت نقطتا S و N موضوعتين مسبقًا،
 * يتم تكييف المقياس والدوران والموقع بدقة وفق جمجمة المريض، مع الحفاظ الكامل
 * على المعالم التي وضعها الطبيب بالفعل.
 */
export function suggestLandmarks(
  imageWidth: number,
  imageHeight: number,
  existingLandmarks?: Partial<Record<LandmarkCode, Pt>>,
  patientInfo?: { age?: number; gender?: string },
): Record<LandmarkCode, Pt> {
  const w = Math.max(100, imageWidth);
  const h = Math.max(100, imageHeight);

  // إحداثيات قياسية موحّدة ومعايرة بدقة متناهية وفق معايير WebCeph المستخرجة من 15 حالة سريرية حقيقية
  // من مركز عقلان على منصة WebCeph (متوسطات وتوزيعات تشريحية حقيقية)
  const canonicalNorm: Record<LandmarkCode, Pt> = {
    S: { x: 0.3694, y: 0.3918 },     // مركز السرج التركي (Sella)
    N: { x: 0.6804, y: 0.3410 },     // درز العظم الأنفي الجبهي (Nasion)
    Or: { x: 0.6234, y: 0.4460 },    // أخفض نقطة على حافة الحجاج السفلي (Orbitale)
    Po: { x: 0.2708, y: 0.4601 },    // أعلى حافة مجرى السمع الظاهر (Porion)
    Ba: { x: 0.2639, y: 0.5252 },    // الحافة الأمامية للثقبة العظمى القاعدية (Basion)
    Co: { x: 0.3192, y: 0.4556 },    // قمة لقمة الفك السفلي (Condylion)
    Ar: { x: 0.3069, y: 0.4974 },    // نقطة التقاطع المفصلي (Articulare)
    ANS: { x: 0.7125, y: 0.5202 },   // الشوكة الأنفية الأمامية (Anterior Nasal Spine)
    PNS: { x: 0.4715, y: 0.5277 },   // الشوكة الأنفية الخلفية (Posterior Nasal Spine)
    A: { x: 0.6935, y: 0.5369 },     // النقطة A (أعمق نقطة بالفك العلوي)
    B: { x: 0.6753, y: 0.6813 },     // النقطة B (أعمق نقطة بالفك السفلي)
    Pog: { x: 0.6827, y: 0.7192 },   // أقصى بروز عظمي لذقن الفك السفلي (Pogonion)
    Gn: { x: 0.6753, y: 0.7375 },    // ناثيون (Gnathion - بين Pog و Me)
    Me: { x: 0.6505, y: 0.7472 },    // منتون (Menton - أخفض نقطة في الارتفاق الذقني)
    Go: { x: 0.3506, y: 0.6430 },    // جونيون (Gonion - زاوية الفك السفلي)
    D: { x: 0.6779, y: 0.7038 },     // مركز الارتفاق الذقني (PM / Symphysis center)
    U1A: { x: 0.6718, y: 0.5465 },   // ذروة جذر القاطع العلوي (U1 Root Tip)
    U1: { x: 0.7209, y: 0.6170 },    // حافة القاطع العلوي القاطعة (U1 Incisal Tip)
    L1A: { x: 0.6654, y: 0.6680 },   // ذروة جذر القاطع السفلي (L1 Root Tip)
    L1: { x: 0.7065, y: 0.6111 },    // حافة القاطع السفلي القاطعة (L1 Incisal Tip)
    OcclA: { x: 0.7137, y: 0.6140 },  // نقطة الإطباق الأمامية (Anterior occlusal point)
    OcclP: { x: 0.5920, y: 0.6050 },  // نقطة الإطباق الخلفية (Posterior occlusal point)
    Prn: { x: 0.8287, y: 0.4934 },   // قمة الأنف الرخوة (Pronasale)
    Sn: { x: 0.7642, y: 0.5326 },    // تحت الأنف الرخوة (Subnasale)
    Ls: { x: 0.7638, y: 0.5685 },    // الشفة العليا (Labrale superius)
    Li: { x: 0.7577, y: 0.6458 },    // الشفة السفلى (Labrale inferius)
    PogS: { x: 0.7296, y: 0.7119 },  // ذقن الأنسجة الرخوة (Soft tissue Pogonion)
  };

  // إحداثيات الإطار المرجعي لقاعدة الجمجمة (S-N Frame Coordinates)
  // حيث تمثل S الأصل (0,0) و N النقطة (1,0)، والمحور العمودي لأسفل
  // مستخرجة ومحسوبة رياضياً من عينة الحالات السريرية الحقيقية (Empirical S-N Frame)
  const snFrame: Record<LandmarkCode, { sx: number; sy: number }> = {
    S: { sx: 0, sy: 0 },
    N: { sx: 1, sy: 0 },
    Or: { sx: 0.7259, sy: 0.3917 },
    Po: { sx: -0.3613, sy: 0.2098 },
    Ba: { sx: -0.4457, sy: 0.4720 },
    Co: { sx: -0.2117, sy: 0.2245 },
    Ar: { sx: -0.2883, sy: 0.3875 },
    ANS: { sx: 0.9251, sy: 0.7593 },
    PNS: { sx: 0.1861, sy: 0.6227 },
    A: { sx: 0.8512, sy: 0.8133 },
    B: { sx: 0.6586, sy: 1.3907 },
    Pog: { sx: 0.6438, sy: 1.5503 },
    Gn: { sx: 0.6041, sy: 1.6190 },
    Me: { sx: 0.5203, sy: 1.6418 },
    Go: { sx: -0.2889, sy: 1.0102 },
    D: { sx: 0.6444, sy: 1.4837 },
    U1A: { sx: 0.7743, sy: 0.8374 },
    U1: { sx: 0.8581, sy: 1.1614 },
    L1A: { sx: 0.6406, sy: 1.3318 },
    L1: { sx: 0.8190, sy: 1.1264 },
    OcclA: { sx: 0.8385, sy: 1.1439 },
    OcclP: { sx: 0.4783, sy: 1.0211 },
    Prn: { sx: 1.3040, sy: 0.7277 },
    Sn: { sx: 1.0706, sy: 0.8443 },
    Ls: { sx: 1.0353, sy: 0.9910 },
    Li: { sx: 0.9423, sy: 1.3032 },
    PogS: { sx: 0.7937, sy: 1.5528 },
  };

  // إطار تعديل نمو الأطفال واليافعين (Pediatric Growth-Adjusted Frame <= 14 yrs)
  // حيث يكون الارتفاع الوجهي السفلي N-Me أقصر وزاوية الفك السفلي أكثر انفراجاً
  const pedSnFrame: Partial<Record<LandmarkCode, { sx: number; sy: number }>> = {
    Or: { sx: 0.7097, sy: 0.3833 },
    Po: { sx: -0.3555, sy: 0.1906 },
    Ba: { sx: -0.4304, sy: 0.4622 },
    Co: { sx: -0.2198, sy: 0.2050 },
    Ar: { sx: -0.2974, sy: 0.3580 },
    ANS: { sx: 0.8986, sy: 0.7092 },
    PNS: { sx: 0.1691, sy: 0.5620 },
    A: { sx: 0.8174, sy: 0.7508 },
    B: { sx: 0.6433, sy: 1.3447 },
    Pog: { sx: 0.6385, sy: 1.4687 },
    Gn: { sx: 0.6015, sy: 1.5259 },
    Me: { sx: 0.5186, sy: 1.5381 },
    Go: { sx: -0.2862, sy: 0.8908 },
    D: { sx: 0.6397, sy: 1.4079 },
    U1A: { sx: 0.7512, sy: 0.6863 },
    U1: { sx: 0.8258, sy: 1.0304 },
    L1A: { sx: 0.6392, sy: 1.3063 },
    L1: { sx: 0.7981, sy: 1.0352 },
    OcclA: { sx: 0.8124, sy: 1.0328 },
    OcclP: { sx: 0.4578, sy: 0.8958 },
    Prn: { sx: 1.2580, sy: 0.6694 },
    Sn: { sx: 1.0315, sy: 0.7945 },
    Ls: { sx: 1.0028, sy: 0.9207 },
    Li: { sx: 0.9145, sy: 1.1742 },
    PogS: { sx: 0.7712, sy: 1.4639 },
  };

  const existing = existingLandmarks ?? {};
  const hasSN = existing.S != null && existing.N != null;
  const hasNMe = !hasSN && existing.N != null && existing.Me != null;

  const result: Partial<Record<LandmarkCode, Pt>> = {};

  if (hasSN) {
    const sPt = existing.S!;
    const nPt = existing.N!;
    const dx = nPt.x - sPt.x;
    const dy = nPt.y - sPt.y;
    const snLen = Math.hypot(dx, dy);
    const cosA = snLen > 0 ? dx / snLen : 1;
    const sinA = snLen > 0 ? dy / snLen : 0;

    for (const def of LANDMARKS) {
      const code = def.code;
      if (existing[code] != null) {
        result[code] = { ...existing[code]! };
      } else {
        const frame = (patientInfo?.age != null && patientInfo.age <= 14)
          ? (pedSnFrame[code] ?? snFrame[code])
          : snFrame[code];
        
        // التحويل الدائري والتكبير من قاعدة الجمجمة S-N
        const rx = (frame.sx * cosA - frame.sy * sinA) * snLen;
        const ry = (frame.sx * sinA + frame.sy * cosA) * snLen;
        result[code] = {
          x: round1(sPt.x + rx),
          y: round1(sPt.y + ry),
        };
      }
    }
  } else if (hasNMe) {
    const p1Code: LandmarkCode = "N";
    const p2Code: LandmarkCode = "Me";
    const p1Actual = existing[p1Code]!;
    const p2Actual = existing[p2Code]!;
    const p1Canon = { x: canonicalNorm[p1Code].x * w, y: canonicalNorm[p1Code].y * h };
    const p2Canon = { x: canonicalNorm[p2Code].x * w, y: canonicalNorm[p2Code].y * h };

    const dxActual = p2Actual.x - p1Actual.x;
    const dyActual = p2Actual.y - p1Actual.y;
    const distActual = Math.hypot(dxActual, dyActual);

    const dxCanon = p2Canon.x - p1Canon.x;
    const dyCanon = p2Canon.y - p1Canon.y;
    const distCanon = Math.hypot(dxCanon, dyCanon);

    const scale = distCanon > 0 ? distActual / distCanon : 1;
    const angleActual = Math.atan2(dyActual, dxActual);
    const angleCanon = Math.atan2(dyCanon, dxCanon);
    const dAngle = angleActual - angleCanon;
    const cosA = Math.cos(dAngle);
    const sinA = Math.sin(dAngle);

    for (const def of LANDMARKS) {
      const code = def.code;
      if (existing[code] != null) {
        result[code] = { ...existing[code]! };
      } else {
        const cPt = { x: canonicalNorm[code].x * w, y: canonicalNorm[code].y * h };
        const rx = (cPt.x - p1Canon.x) * scale;
        const ry = (cPt.y - p1Canon.y) * scale;
        const rotX = rx * cosA - ry * sinA;
        const rotY = rx * sinA + ry * cosA;
        result[code] = {
          x: round1(p1Actual.x + rotX),
          y: round1(p1Actual.y + rotY),
        };
      }
    }
  } else {
    for (const def of LANDMARKS) {
      const code = def.code;
      if (existing[code] != null) {
        result[code] = { ...existing[code]! };
      } else {
        result[code] = {
          x: round1(canonicalNorm[code].x * w),
          y: round1(canonicalNorm[code].y * h),
        };
      }
    }
  }

  return result as Record<LandmarkCode, Pt>;
}


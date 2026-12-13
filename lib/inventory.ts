/**
 * المخزون والمستهلكات السنية — المنطق الخالص.
 *
 * دستور هذه الوحدة بندان من المرحلة التاسعة، لا يُمسّان:
 *
 * ١) **الرصيد اشتقاقٌ رياضي من الحركات.** ما يُخزَّن حركةٌ ما — إدخالٌ أو صرفٌ أو
 *    تسوية — والرصيد مجموعها الموقَّع في أي لحظة. لا حقلَ رصيدٍ في القاعدة يُعدَّل،
 *    وتعديلُه كحقل رقمي محظور دستوريًا (ZONE_D): المواد تضيع في العيادات لا بسرقة
 *    كبيرة، بل بحقلٍ يُحرَّر يدويًا بلا حركةٍ يشهد عليها.
 *
 * ٢) **كل تسوية مبرَّرها موثَّق.** التسوية هي الحركة الوحيدة التي تُغيّر الرصيد بلا
 *    ورقة شراء ولا وصفة صرف، فلولاه صارت بابًا خلفيًا أنظف من السرقة: تصفير
 *    النقص كله بضغطة، والجرد يبدو سليمًا وهو مُزوَّر.
 *
 * صلاحيات الدفعات: الإدخال يحمل تاريخ صلاحية (دفعة)، والصرف يستهلك الدفعات
 * بالأقرب انتهاءً (FEFO) — القاعدة العملية في مستهلكات الأسنان قبل أن تنتهي
 * مادة على الرف ويُكتشف ذلك يوم الحاجة إليها.
 */

import { quantityAtoms } from "./inventory-domain/quantities";

export type MovementKind = "in" | "out" | "adjust";

export const MOVEMENT_KINDS: MovementKind[] = ["in", "out", "adjust"];

export const MOVEMENT_LABEL: Record<MovementKind, string> = {
  in: "إدخال (شراء/استلام)",
  out: "صرف استهلاك",
  adjust: "تسوية جرد",
};

export function isMovementKind(value: unknown): value is MovementKind {
  return typeof value === "string" && (MOVEMENT_KINDS as string[]).includes(value);
}

export interface MovementLike {
  kind: MovementKind;
  /** موجبٌ للحركات؛ التسوية تحمل إشارتها (جمع أو نقص) في القيمة نفسها. */
  qty: number;
}

/** أثر حركة واحدة على الرصيد — الإدخال يزيد والصرف ينقص والتسوية كما وُقّعت. */
export function signedQty(kind: MovementKind, qty: number): number {
  if (kind === "out") return -Math.abs(qty);
  if (kind === "adjust") return qty;
  return Math.abs(qty);
}

/**
 * الرصيد المشتق: مجموع الحركات الموقَّع.
 *
 * هذا هو «الاشتقاق الرياضي» نصًّا في معيار القبول — والقاعدة تحسبه بجملة SUM
 * واحدة داخل المعاملة عند كل حركة، فلا يظهر رصيدٌ في شاشةٍ وخلافه في أخرى.
 */
export function deriveBalance(movements: MovementLike[]): number {
  return movements.reduce((sum, m) => sum + signedQty(m.kind, m.qty), 0);
}

export interface MovementCheck {
  ok: boolean;
  message?: string;
}

/**
 * فحص حركة قبل كتابتها — تُعاد الفحوص نفسها داخل معاملة القاعدة بعد قفل صفّ
 * البند، لأن موظفين اثنين يصرفان آخر علبتين في اللحظة نفسها كان سيُنقص أحدهما
 * رصيدًا لا يكفيه لو فُحص الرصيد خارج القفل.
 */
export function validateMovement(
  kind: MovementKind,
  qty: number,
  reason: string | null,
  balance: number,
): MovementCheck {
  if (!Number.isFinite(qty)) return { ok: false, message: "الكمية رقمٌ غير منطقي." };
  // Match NUMERIC(12,3) exactly, without rounding a quantity after its value or
  // stock availability has already been checked. Decimal text avoids rejecting
  // valid values such as 1.001 because of binary multiplication noise.
  try {
    quantityAtoms(String(Math.abs(qty)), 3, true);
  } catch {
    return { ok: false, message: "الكمية تتجاوز المدى المدعوم أو ثلاث منازل عشرية." };
  }
  if (kind === "adjust") {
    if (qty === 0) {
      return { ok: false, message: "التسوية الصفرية لا معنى لها — إن صحّ الجرد فلا حركة." };
    }
    if (!reason || !reason.trim()) {
      return { ok: false, message: "سبب التسوية إلزامي — لا تسوية بلا مبرر موثَّق." };
    }
    /* (INV-AUDIT) تسوية النقص لا تتجاوز ما على الرف: الجرد يعدّ ما هو موجود، ولا يجد
       رصيدًا سالبًا — نقصٌ أكبر من الرصيد خطأ إدخال لا جرد. */
    if (qty < 0 && balance + qty < 0) {
      return { ok: false, message: `النقص (${-qty}) أكبر من الرصيد الحالي (${balance}) — التسوية تنزل بالرصيد إلى الصفر على الأكثر.` };
    }
    return { ok: true };
  }
  if (qty <= 0) return { ok: false, message: "الكمية يجب أن تكون أكبر من صفر." };
  if (kind === "out" && qty > balance) {
    return { ok: false, message: `الرصيد الحالي (${balance}) لا يكفي صرف ${qty}.` };
  }
  return { ok: true };
}

export type StockStatus = "out" | "low" | "ok";

/**
 * موضع البند من حد الطلب: «منتهي» شامل الصفر والسالب (سالبٌ يعني نقصًا مسجَّلًا
 * بالحركات — يُصحَّح بتسوية موثَّقة لا بحذف حركة)، و«وصل حد الطلب» عند بلوغه أو النزول عنه.
 */
export function stockStatus(balance: number, minLevel: number): StockStatus {
  if (balance <= 0) return "out";
  if (minLevel > 0 && balance <= minLevel) return "low";
  return "ok";
}

export const STOCK_STATUS_LABEL: Record<StockStatus, string> = {
  out: "منتهي",
  low: "وصل حد الطلب",
  ok: "متوفر",
};

/** الدفعة «قريبة الانتهاء» ضمن هذا العدد من الأيام — شهرٌ مهلة طلب البديل. */
/** الافتراضيّ — يُقرأ من الإعداد `inventory.expiry_soon_days`. */
export const EXPIRY_SOON_DAYS = 30;

export type ExpiryState = "expired" | "soon" | "ok";

export function expiryState(
  expiryDate: string,
  today: string,
  expirySoonDays: number = EXPIRY_SOON_DAYS,
): ExpiryState {
  /* عددٌ فاسد يعود إلى الافتراضي: صنفٌ يُعلَن «يقارب الانتهاء» بلا سببٍ يُفقد
     التنبيهَ معناه، وصنفٌ لا يُعلَن ينتهي في الرفّ. */
  const soonDays = Number.isFinite(expirySoonDays) && expirySoonDays > 0
    ? expirySoonDays
    : EXPIRY_SOON_DAYS;
  const e = new Date(`${expiryDate}T00:00:00Z`).getTime();
  const t = new Date(`${today}T00:00:00Z`).getTime();
  if (!Number.isFinite(e) || !Number.isFinite(t)) return "ok";
  const days = Math.round((e - t) / 86400000);
  if (days < 0) return "expired";
  if (days <= soonDays) return "soon";
  return "ok";
}

export interface BatchLike extends MovementLike {
  /** Local clinic day at issue time. Date-only fixtures already carry this day. */
  movementDay?: string;
  id: number;
  createdAt: string;
  expiryDate: string | null;
}

export interface BatchRemaining {
  id: number;
  expiryDate: string | null;
  inQty: number;
  remaining: number;
}

export interface BatchResult {
  batches: BatchRemaining[];
  /** صافي التسويات غير المغطّاة بدفعات: يُضاف إلى بقايا الدفعات فيساوي الرصيد بالضبط. */
  adjustTotal: number;
}

/**
 * ما بقي من كل دفعة: الإدخالات بترتيب الأقرب صلاحيةً ثم الأقدم زمنًا، والصرف وتسوية
 * النقص يستهلكانها بهذا الترتيب (FEFO). والتسوية الموجبة (بضاعة وُجدت بالجرد دون
 * دفعة) رصيدٌ بلا دفعة؛ وما خرج زائدًا على الدفعات يُغطّى منه — فيكون `adjustTotal`
 * = التسويات الموجبة − الزائد، ومجموع بقايا الدفعات زائده يساوي الرصيد المشتق بالضبط.
 */
export function batchRemaining(movements: BatchLike[]): BatchResult {
  const byBatch = (a: BatchLike, b: BatchLike): number =>
    (a.expiryDate ?? "9999-12-31").localeCompare(b.expiryDate ?? "9999-12-31")
    || a.createdAt.localeCompare(b.createdAt)
    || a.id - b.id;

  const pool: BatchRemaining[] = [];
  const inputs = new Map(movements.map((movement) => [movement.id, movement]));
  const chronological = [...movements]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);

  const round = (quantity: number) => Math.round(quantity * 1000) / 1000;
  function consume(lots: readonly BatchRemaining[], quantity: number) {
    for (const lot of lots) {
      if (quantity <= 0) break;
      const take = Math.min(lot.remaining, quantity);
      lot.remaining = round(lot.remaining - take);
      quantity = round(quantity - take);
    }
    return quantity;
  }

  let adjustTotal = 0;
  for (const movement of chronological) {
    if (movement.kind === "in") {
      pool.push({ id: movement.id, expiryDate: movement.expiryDate, inQty: Math.abs(movement.qty), remaining: Math.abs(movement.qty) });
      pool.sort((a, b) => byBatch(inputs.get(a.id)!, inputs.get(b.id)!));
      continue;
    }
    if (movement.kind === "adjust") {
      // A documented write-off may remove expired stock. Consume only lots already present.
      adjustTotal = round(adjustTotal + (movement.qty < 0 ? -consume(pool, -movement.qty) : movement.qty));
      continue;
    }
    const day = movement.movementDay ?? movement.createdAt.slice(0, 10);
    const usable = pool.filter(lot => lot.expiryDate === null || lot.expiryDate >= day);
    let remaining = consume(usable, Math.abs(movement.qty));
    const loose = Math.min(remaining, Math.max(0, adjustTotal));
    adjustTotal = round(adjustTotal - loose);
    remaining = round(remaining - loose);
    // Old, already-recorded issues can exceed today's rules. Preserve their total in the replay.
    if (remaining > 0) adjustTotal = round(adjustTotal - consume(pool, remaining));
  }

  return { batches: pool, adjustTotal };
}

/** تصنيفات البنود — قائمة مفتوحة نصًّا لكن هذه هي المدخلات المتعارفة. */
export const ITEM_CATEGORY_LABEL: Record<string, string> = {
  anesthesia: "مخدر",
  filling: "حشوات",
  impression: "مواد طبع",
  ortho: "مستلزمات تقويم",
  surgical: "جراحة",
  hygiene: "تعقيم ونظافة",
  lab_supply: "توريد معمل",
  office: "قرطاسية ومكتب",
  other: "أخرى",
};

export function itemCategoryLabel(category: string): string {
  return ITEM_CATEGORY_LABEL[category] ?? category;
}

/* ────────────────────────── قوالب المواد السنية ومؤشرات صحة المخزون ────────────────────────── */

export interface DentalSupplyPreset {
  name: string;
  category: string;
  unit: string;
  minLevel: number;
  description: string;
}

export const DENTAL_SUPPLY_PRESETS: DentalSupplyPreset[] = [
  { name: "كاربولات بنج ليدوكايين 2% مع أدرينالين", category: "anesthesia", unit: "علبة (50 كاربولة)", minLevel: 2, description: "تخدير موضعي جراحي مع مضيق أوعية" },
  { name: "بنج أرتيكائين 4% (سيبتوكائين)", category: "anesthesia", unit: "علبة (50 كاربولة)", minLevel: 2, description: "تخدير موضعي نافذ للعمليات المعقدة" },
  { name: "إبر بنج قصيرة 30G (للفك العلوي)", category: "anesthesia", unit: "علبة (100 إبرة)", minLevel: 2, description: "إبر تخدير معقمة للاستخدام لمرة واحدة" },
  { name: "إبر بنج طويلة 27G (لبلوك الفك السفلي)", category: "anesthesia", unit: "علبة (100 إبرة)", minLevel: 2, description: "إبر حصر العصب السنخي السفلي" },
  { name: "كمبوزيت راتنجي تجميلي لون A2", category: "filling", unit: "حقنة (4g)", minLevel: 3, description: "حشوة ضوئية تجميلية للأسنان الأمامية والخلفية" },
  { name: "كمبوزيت راتنجي تجميلي لون A3", category: "filling", unit: "حقنة (4g)", minLevel: 3, description: "حشوة ضوئية للمناطق الطبيعية والداكنة" },
  { name: "حمض تخريش فوسفوري 37% (Etchant Gel)", category: "filling", unit: "حقنة", minLevel: 2, description: "جل تخريش الميناء والعاج" },
  { name: "مادة لاصقة للأسنان (Bonding Agent)", category: "filling", unit: "عبوة (5ml)", minLevel: 2, description: "مادة ربط وحشو ضوئي" },
  { name: "مبارد إندو دوارة لعلاج الجذور (Rotary Files)", category: "filling", unit: "طقم", minLevel: 3, description: "مبارد نيكل تيتانيوم لتوسيع القنوات" },
  { name: "أقماع كوتا بيركا ومعجون حشو قنوات", category: "filling", unit: "علبة", minLevel: 2, description: "سد وحشو قنوات العصب الدائم" },
  { name: "بودرة طبعات الألجينات (Alginate)", category: "impression", unit: "كيس (500g)", minLevel: 4, description: "مادة طبعات مطاطية أولية للتشخيص والمقاسات" },
  { name: "سيليكون إضافة للطبعات الدقيقة (Putty/Light)", category: "impression", unit: "طقم", minLevel: 2, description: "طبعات دقيقة لتركيبات الزيركون والجسور" },
  { name: "أسلاك تقويم نيكل تيتانيوم مقاسات متعددة", category: "ortho", unit: "علبة (10 أسلاك)", minLevel: 5, description: "أسلاك تقويم مرنة للمراحل الأولى" },
  { name: "مطاط تقويم ملون (Ligature Ties)", category: "ortho", unit: "كيس (1000 حلقة)", minLevel: 3, description: "تثبيت أسلاك التقويم على الحاصرات" },
  { name: "خيوط جراحية حريرية أو نايلون 3-0 مع إبرة", category: "surgical", unit: "علبة (12 خيط)", minLevel: 2, description: "خياطة جراحية بعد خلع الأسنان والعمليات" },
  { name: "إسفنج جيلاتيني مرقئ للنزيف (Gelatamp)", category: "surgical", unit: "علبة", minLevel: 2, description: "إيقاف النزيف وتحفيز التجلط في التجويف السني" },
  { name: "قفازات فحص طبية نيتريل خالية من البودرة", category: "hygiene", unit: "كرتون (100 قفاز)", minLevel: 5, description: "حماية وتعقيم سريري خالي من مسببات الحساسية" },
  { name: "كمامات طبية ثلاثية الطبقات معقمة", category: "hygiene", unit: "علبة (50 كمامة)", minLevel: 4, description: "وقاية شخصية للطبيب والمساعد والمريض" },
  { name: "رولات قطن طبي وشاش معقم للأسنان", category: "hygiene", unit: "كيس كبير", minLevel: 3, description: "عزل اللعاب وامتصاص الإفرازات السريرية" },
];

export interface InventoryHealthSummary {
  totalItems: number;
  totalBalance: number;
  outOfStockCount: number;
  lowStockCount: number;
  expiredCount: number;
  soonExpiringCount: number;
  healthScore: number; // 0 - 100%
}

export function calculateInventoryHealth(
  items: { balance: number; minLevel: number }[],
  expiredBatchesCount: number,
  soonBatchesCount: number,
): InventoryHealthSummary {
  const totalItems = items.length;
  if (totalItems === 0) {
    return {
      totalItems: 0,
      totalBalance: 0,
      outOfStockCount: 0,
      lowStockCount: 0,
      expiredCount: 0,
      soonExpiringCount: 0,
      healthScore: 100,
    };
  }

  let totalBalance = 0;
  let outOfStockCount = 0;
  let lowStockCount = 0;

  for (const item of items) {
    totalBalance += Math.max(0, item.balance);
    const status = stockStatus(item.balance, item.minLevel);
    if (status === "out") outOfStockCount++;
    else if (status === "low") lowStockCount++;
  }

  const penalty = (outOfStockCount * 15) + (lowStockCount * 5) + (expiredBatchesCount * 20) + (soonBatchesCount * 5);
  const healthScore = Math.max(0, Math.min(100, 100 - penalty));

  return {
    totalItems,
    totalBalance,
    outOfStockCount,
    lowStockCount,
    expiredCount: expiredBatchesCount,
    soonExpiringCount: soonBatchesCount,
    healthScore,
  };
}

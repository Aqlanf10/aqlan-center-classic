/**
 * المال — المنطق الخالص.
 *
 * هذا أخطر ملف في البرنامج. خطأ في اللوحة يُصحَّح بإعادة تحميل الصفحة؛ وخطأ هنا
 * يظهر بعد شهر في رصيد مريض يجادل عليه، أو في صندوق ينقص ولا أحد يعرف لماذا.
 *
 * ثلاث قواعد تحكم كل سطر:
 *
 * ١) **المبالغ تُخزَّن أعدادًا صحيحة**، لا كسورًا عشرية. `0.1 + 0.2` في جافاسكربت
 *    ليست `0.3`، وجمع مئة دفعة بهذا الحساب يعطي رصيدًا يخالف الورقة بريالات. الريال
 *    اليمني بلا كسور عمليًا، والسعودي والدولار يُخزَّنان بالهللة والسنت.
 *
 * ٢) **كل دفعة تحمل سعر صرفها لحظة الدفع**. سعر الصرف في اليمن يتغيّر أسبوعيًا
 *    وأحيانًا يوميًا. لو حُسبت الدفعات القديمة بسعر اليوم لتغيّر رصيد كل مريض كلما
 *    حُدِّث السعر — وهو ما يجعل السجل بلا معنى. السعر يُنسخ في صفّ الدفعة ولا يُقرأ
 *    من الإعدادات بعدها أبدًا.
 *
 * ٣) **العملة الأساسية للمركز دستورية — YER — وعملة الاتفاق يمني أو سعودي أو
 *    دولار**. الفاتورة والخطة بعملة الاتفاق، والتحصيل يسوّي دلو عملة هدفه
 *    (فاتورتها أو خطتها أو الأساس)، والأرصدة تبقى مفصولة بعملة الاتفاق —
 *    لا رقم واحد يمزج عملات بلا تحويلٍ مسجّل (TD-05 / P-01).
 */

export type Currency = "YER" | "SAR" | "USD";

/** عملة القاعدة المحاسبية للمركز — كل الموازنات والانحرافات تُقاس بها. */
export const CLINIC_BASE_CURRENCY: Currency = "YER";

export const CURRENCIES: Currency[] = ["YER", "SAR", "USD"];

export const CURRENCY_LABEL: Record<Currency, string> = {
  YER: "ريال يمني",
  SAR: "ريال سعودي",
  USD: "دولار",
};

export const CURRENCY_SHORT: Record<Currency, string> = {
  YER: "ر.ي",
  SAR: "ر.س",
  USD: "$",
};

/**
 * الوحدات الصغرى في الوحدة الكبرى لكل عملة.
 *
 * الريال اليمني بلا فئات صغرى متداولة — الفلس اختفى عمليًا — فيُخزَّن بوحدته. أما
 * السعودي والدولار فبمئة، لأن «12.50 دولارًا» رقم يُكتب فعلًا في العيادة.
 */
export const MINOR_UNITS: Record<Currency, number> = { YER: 1, SAR: 100, USD: 100 };

export function isCurrency(value: unknown): value is Currency {
  return typeof value === "string" && (CURRENCIES as string[]).includes(value);
}

/**
 * (P-01 owner review — تصحيح ٣) عملةٌ مالية مجهولة = فسادُ بياناتٍ لا افتراضُ أساس.
 *
 * القاعدة القديمة كانت: عملةٌ لا تُعرَف؟ فلتُعامل كأنها يمني. وذلك إعادةُ وسمٍ
 * صامتة: صفٌّ فاسد العملة (أو تاريخيٌّ غريب) يدخل الميزان يمنيًّا فيُخلط المال
 * ويحسب رصيدًا خاطئًا بصمت — والعيبُ لا يُكتشف إلا في أرشيف.
 *
 * القاعدة الجديدة (fail-closed): أي عملة مجهولة تشارك في الأرصدة أو التقارير
 * تُرفض فورًا برسالة سلامةٍ مالية صريحة تحمل الجهة والمعرّف والقيمة الفاسدة.
 * استبدالُ العملة أو تخطي الصف ليس خيارًا: الفساد يُقال لا يُدار.
 */
export class FinancialCurrencyIntegrityError extends Error {
  readonly entity: string;
  readonly identifier: string;
  readonly currency: string;

  constructor(entity: string, identifier: string, currency: string) {
    super(
      `سلامة العملة المالية: ${entity} ${identifier} يحمل عملة غير معروفة «${currency}» — `
        + `العملة لا تُفترض يمنيًّا ولا تُخلط؛ صحّح الصف ثم أعد المحاولة.`,
    );
    this.name = "FinancialCurrencyIntegrityError";
    this.entity = entity;
    this.identifier = identifier;
    this.currency = currency;
  }
}

/**
 * تحقّق عملة صفٍّ مالي قبل دخوله الأرصدة/التقارير — fail-closed.
 *
 * تُستدعى على كل عملةٍ مقروءة من قاعدة البيانات قبل أن تشارك في أي حساب مالي:
 * عملة الفاتورة، عملة الخطة، وعملة الدفعة (الحد الأدنى الذي نصّت عليه مراجعة
 * المالك). ما ليس عملةً معروفة يرفع FinancialCurrencyIntegrityError.
 */
export function requireCurrency(
  value: unknown,
  entity: string,
  identifier: string | number,
): Currency {
  if (!isCurrency(value)) {
    throw new FinancialCurrencyIntegrityError(entity, String(identifier), String(value));
  }
  return value;
}

/**
 * يحوّل ما كتبه الإنسان إلى عدد صحيح من الوحدات الصغرى.
 *
 * يقبل الأرقام العربية الهندية والفواصل العشرية والآلاف («12,500» و«١٢٥٠٠»)، لأن هذا
 * ما تكتبه الاستقبال فعلًا. ويعيد `null` لما لا يُقرأ رقمًا — ورفضُ الإدخال أفضل من
 * تخزين صفر بصمت.
 */
export function parseAmount(input: string, currency: Currency): number | null {
  const western = String(input).trim()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٫،]/g, ".");
  const [integer, fraction = "", extra] = western.split(".", 3);
  if (extra !== undefined || (!integer && !fraction) || !/^\d*$/.test(fraction)) return null;
  // Check complete, consistent thousands groups before removing separators.
  if (!/^\d*$/.test(integer) && !/^\d{1,3}([,٬_ \u00a0\u202f])\d{3}(?:\1\d{3})*$/.test(integer)) return null;
  if (!isCurrency(currency)) return null;
  const places = MINOR_UNITS[currency] === 1 ? 0 : 2;
  const whole = integer.replace(/\D/g, "") || "0";
  // Round from the first discarded decimal digit, without a floating-point major amount.
  const minor = Number(whole + fraction.slice(0, places).padEnd(places, "0"));
  const rounded = minor + (fraction.charAt(places) >= "5" ? 1 : 0);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function fixedCents(minor: number): string {
  const digits = String(Math.abs(minor)).padStart(3, "0");
  return (minor < 0 ? "-" : "") + digits.slice(0, -2) + "." + digits.slice(-2);
}

/** يعيد العدد الصحيح إلى صورته المقروءة. */
export function formatAmount(minor: number, currency: Currency): string {
  const units = MINOR_UNITS[currency];
  const fixed = units === 1 ? Math.round(minor).toString()
    : Number.isSafeInteger(minor) ? fixedCents(minor) : (minor / units).toFixed(2);
  const [whole, fraction] = fixed.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fraction ? `${grouped}.${fraction}` : grouped;
}

/**
 * عكسُ `parseAmount` لنماذج الإدخال: يعيد المبلغ المخزَّن بالوحدات الصغرى نصًّا
 * بالوحدات الكبرى صالحًا لملء خانةٍ تُقرأ لاحقًا بـ `parseAmount` نفسها.
 *
 * عشرون دولارًا تُخزَّن ٢٠٠٠ سنت وتعود «20» — لا «2000». الملء المباشر بالقيمة
 * الصغرى كان يضاعف المبلغ مئة ضعف عند كل حفظ، فصار السعر المجلوب ألفين دولار.
 * الحساب صحيحٌ بالأعداد الصحيحة فلا كسور عائمة تفسد الدورة ذهابًا وإيابًا.
 */
export function toInputAmount(minor: number, currency: Currency): string {
  const units = MINOR_UNITS[currency];
  if (units === 1) return String(minor);
  if (Number.isSafeInteger(minor)) return fixedCents(minor).replace(/\.?0+$/, "");
  const whole = Math.trunc(minor / units);
  const cents = minor % units;
  if (cents === 0) return String(whole);
  const padded = String(cents).padStart(String(units).length - 1, "0").replace(/0+$/, "");
  return `${whole}.${padded}`;
}

export function formatMoney(minor: number, currency: Currency): string {
  return `${formatAmount(minor, currency)} ${CURRENCY_SHORT[currency]}`;
}

/**
 * يحوّل مبلغًا بعملة إلى ما يعادله بالعملة الأساسية.
 *
 * `rate` هو كم وحدةً أساسية تساوي **وحدةً واحدة كبرى** من العملة المدفوعة (مثلًا
 * 530 ريالًا يمنيًا للدولار). القسمة على الوحدات الصغرى تجري قبل الضرب لا بعده حتى
 * لا يُضرب السنت في السعر فيصير المبلغ مئة ضعف.
 */
export function toBaseAmount(
  minor: number,
  currency: Currency,
  base: Currency,
  rate: number,
): number {
  if (currency === base) return minor;
  const major = minor / MINOR_UNITS[currency];
  return Math.round(major * rate * MINOR_UNITS[base]);
}

export interface SettlementAllocation {
  paymentId:number;sourceInvoiceId:number;targetInvoiceId:number;sourceCurrency:"YER";targetCurrency:"SAR";
  sourceMinor:number;targetMinor:number;documentId:number;
}
export interface PaymentLike {
  /** Verified non-cash allocation; never changes the receipt's cash fields. */
  settlementAllocation?: SettlementAllocation;
  amountMinor: number;
  currency: Currency;
  exchangeRate: number;
  baseAmountMinor: number;
  /** الاسترداد يُسجَّل دفعةً سالبة الأثر، لا يُحذف: المحذوف لا يُراجَع. */
  kind: "payment" | "refund";
}

export interface InvoiceLike {
  totalMinor: number;
  discountMinor: number;
  status: "open" | "paid" | "cancelled";
}

/** صافي الفاتورة بعد الخصم — ولا يقلّ عن صفر مهما بلغ الخصم. */
export function invoiceNet(invoice: InvoiceLike): number {
  if (invoice.status === "cancelled") return 0;
  return Math.max(0, invoice.totalMinor - invoice.discountMinor);
}

/** ما حُصّل فعلًا بالعملة الأساسية: الدفعات ناقص الاستردادات. */
export function collectedBase(payments: PaymentLike[]): number {
  return payments.reduce(
    (total, payment) =>
      total + (payment.kind === "refund" ? -payment.baseAmountMinor : payment.baseAmountMinor),
    0,
  );
}

export interface Balance {
  billedMinor: number;
  collectedMinor: number;
  /** ما كان على المريض قبل بدء النظام — دَينٌ حقيقي لا فاتورة في هذا النظام. */
  openingMinor: number;
  /** موجب = على المريض، سالب = له عندنا. */
  dueMinor: number;
}

/**
 * رصيد المريض.
 *
 * الرقم الذي يُسأل عنه على الباب. سالبًا يعني أن للمريض رصيدًا عندنا — وهي حالة
 * حقيقية تحدث عند الاسترداد أو الدفع المقدّم، وإخفاؤها بجعل الأدنى صفرًا يعني أن
 * تضيع أموال المرضى بصمت.
 *
 * والرصيد الافتتاحي يدخل الحساب كما تدخله الفاتورة: من كان عليه مئة ألف قبل تشغيل
 * النظام لا يصير حسابه صفرًا لأن النظام جديد. لكنه يبقى **بندًا مستقلًا** لا يُخلط
 * بالمفوتر، لأنه ليس إيراد هذه الفترة ولا يستحق عليه عمولة.
 */
export function patientBalance(
  invoices: InvoiceLike[],
  payments: PaymentLike[],
  openingMinor = 0,
): Balance {
  const billedMinor = invoices.reduce((total, invoice) => total + invoiceNet(invoice), 0);
  const collectedMinor = collectedBase(payments);
  return {
    billedMinor,
    collectedMinor,
    openingMinor,
    dueMinor: openingMinor + billedMinor - collectedMinor,
  };
}

/* ─── TD-05: رصيد المريض بعملاته المستقلة ────────────────────────────────────
 *
 * المفهومان اللذان لا يُخلطان بعد اليوم (TD-05):
 *
 * أ) العملة الأساسية للمركز — YER ثابتةً دستوريًّا (CLINIC_BASE_CURRENCY):
 *    عملة الدفاتر والموازنات والمكافئات، لا عملة كل حساب مريض.
 *
 * ب) عملة الاتفاق المالي للمريض — YER أو SAR أو USD بحسب اتفاقه:
 *    عملة خطته وفواتيره وأقساطه وكشف حسابه.
 *
 * فالرصيد ليس رقمًا واحدًا أبدًا حين تختلف عملات الاتفاقات: عشرة آلاف ريال يمني
 * وخمسمئة سعودي ومئة دولار أرقامٌ ثلاثة، وجمعها في رقمٍ واحد بلا تحويلٍ مسجَّل
 * تزويرٌ محاسبي بصمت. الرصيد الصحيح **دلوٌ لكل عملة**، والدفعات تُسوّي الدلو
 * الذي خُصَّت له:
 *
 *  - الدفعة المرتبطة بفاتورة تُسوّي دلو عملة تلك الفاتورة (بمبلغها إن كانت بعملتها،
 *    وبمكافئها الأساسي المسجَّل بسعر يومها إن كانت بعملة أخرى عن فاتورةٍ أساسية —
 *    وهو العقد الموثَّق القائم للدفعات العابرة للعملات).
 *  - الدفعة «على الحساب» (بلا فاتورة) المقيَّدة على خطة (TD-05 owner review —
 *    الدفعة المقدَّمة قبل الفوترة) تُسوّي دلو عملة تلك الخطة.
 *  - الدفعة «على الحساب» بلا فاتورةٍ ولا خطة تُسوّي دلو العملة الأساسية — والدفع
 *    الأجنبي هكذا يُرفض عند الإنشاء أصلًا، فلا يصل إلى هنا إلا بالأساس.
 *
 * (المراجعة النهائية للمال ٣) والدفعات العابرة ضد فاتورةٍ غير أساسية (دولارٌ
 * لفاتورة سعودية مثلًا) تُرفض في كل مسارات القراءة كذلك: الإنشاء يرفضها أصلًا،
 * وما وُجد منها تاريخيًّا (إن وُجد) فسادُ بياناتٍ يُقال (fail-closed) — لا سعر
 * تاريخيًّا للعملة الهدف على المستند يحوّله بأمان، فيُقيَّد بالمكافئ الأساسي
 * في دلوٍ أجنبي فتُعرض 195,000 هللة سعوديةً وهي مكافئٌ يمني.
 */

/** فاتورةٌ تعرف عملتها — كل فاتورة بعد TD-05 تحمل عملتها معها. */
export interface CurrencyInvoiceLike extends InvoiceLike {
  baseCurrency: Currency;
  /** حصة التأمين الموافق عليها بوثيقة رسمية — تُحسم من ذمة المريض وتُنقل إلى ذمم شركات التأمين. */
  insuranceApprovedMinor?: number;
}

/** دفعةٌ تعرف هدف تسويتها: عملة فاتورتها، أو عملة خطتها، أو null إذا كانت «على
 * الحساب» بالعملة الأساسية (الهدف الصريح الوحيد الباقي بلا فاتورةٍ ولا خطة).
 * (المراجعة النهائية للمال ٣) معها معرّف الدفعة إن توافر — ليصل إلى رسالة خطأ
 * التسوية الدقيقة (أجنبي→أجنبي) اسم الدفعة نفسها. */
export interface CurrencyPaymentLike extends PaymentLike {
  invoiceCurrency: Currency | null;
  id?: number | null;
}

/**
 * (المراجعة النهائية للمال ٣) قيمة تسوية الدفعة بدلو هدفها — قاعدةٌ واحدة
 * لكل مسارات قراءة P-01 (الأرصدة والتقارير والعمولة):
 *
 *   - الدفعة بعملة الهدف نفسها: بمبلغها (amount_minor).
 *   - الهدف هو العملة الأساسية (YER): بمكافئها الأساسي المسجَّل بسعر يومها
 *     (base_amount_minor) — العقد الموثَّق القائم للدفعات العابرة إلى الأساس.
 *   - ما عداهما (أجنبي → أجنبي، مثل دولارٍ لفاتورة سعودية): لا سعر تاريخيًّا
 *     للعملة الهدف على المستند يسمح بتحويلًا آمن — فالتسوية تُرفض
 *     (FinancialCurrencyIntegrityError)؛ لا تُخمَّن بالمكافئ الأساسي ولا بسعر
 *     اليوم ولا تُسقَط بصمت.
 */
export function settlePaymentMinor(
  payment: { amountMinor: number; currency: Currency; baseAmountMinor: number; id?: number | null },
  target: Currency,
): number {
  if (payment.currency === target) return payment.amountMinor;
  if (target === CLINIC_BASE_CURRENCY) return payment.baseAmountMinor;
  throw new FinancialCurrencyIntegrityError(
    "تسوية دفعة عبر عملتين أجنبيتين بلا سعرٍ مسجَّل للهدف",
    payment.id != null
      ? `#${payment.id}: ${payment.currency} → ${target}`
      : `${payment.currency} → ${target}`,
    "تسوية أجنبية بأجنبية",
  );
}

/**
 * عملة هدف التسوية عند غياب مستندٍ صريح.
 *
 * الدفعة العادية بلا فاتورة/خطة هي على الحساب بالعملة الأساسية فقط. أما
 * الاسترداد التاريخي الحر (بيانات قديمة قبل إلزام reversalOfId) فيبقى في عملة
 * الاسترداد نفسها؛ إسقاطه إلى YER يغيّر دلو المريض ويخالف تقرير العمولات.
 * المرجع المحلول — فاتورة أو خطة — يعلو دائمًا على هذه القاعدة.
 */
export function settlementTargetCurrency(
  payment: { kind: string; currency: Currency },
  resolvedTarget: Currency | null,
): Currency {
  if (resolvedTarget !== null) return resolvedTarget;
  return payment.kind === "refund" ? payment.currency : CLINIC_BASE_CURRENCY;
}

/**
 * (المراجعة النهائية للمال ٢) مرجع عملة مستندٍ مالي مع **مالكه**: الملكية شرط
 * حلٍّ لا مجرد وجود المعرف في النطاق. القاعدة لا تحفظ قيدًا مركبًا يثبت أن
 * فاتورة الدفعة لمريضها نفسه، فمسارات الكتابة القانونية تمنعه — لكن البيانات
 * المستوردة/التاريخية الفاسدة قد تشير لفاتورة مريضٍ آخر داخل النطاق نفسه؛
 * فذلك فسادُ ربطٍ يُقال لا هدفٌ يُستعار.
 */
export interface DocumentCurrencyRef {
  /** مالك المستند (المريض) — يجب أن يطابق مالك الدفعة المحيلة. */
  patientId: number;
  currency: Currency;
}

/**
 * (P1-5ب) الرصيد الافتتاحي بعملاته — قرار المالك: «ما كان بالسعودي يبقى بالسعودي،
 * واليمني باليمني، والدولار بالدولار». الرقم المفرد (الشكل القديم) رصيدٌ أساسي.
 */
export type OpeningByCurrency = Partial<Record<Currency, number>>;

export function openingByCurrencyOf(opening: number | OpeningByCurrency | null | undefined): Record<Currency, number> {
  const result = {} as Record<Currency, number>;
  for (const currency of CURRENCIES) result[currency] = 0;
  if (typeof opening === "number") result[CLINIC_BASE_CURRENCY] = opening;
  else if (opening) for (const currency of CURRENCIES) result[currency] = opening[currency] ?? 0;
  return result;
}

/** أرصدة المريض — دلوٌ مستقل لكل عملة، لا يُجمع بينها أبدًا. */
export function patientBalancesByCurrency(
  invoices: CurrencyInvoiceLike[],
  payments: CurrencyPaymentLike[],
  opening: number | OpeningByCurrency = 0,
): Record<Currency, Balance> {
  const buckets = {} as Record<Currency, Balance>;
  const openingMinors = openingByCurrencyOf(opening);
  for (const currency of CURRENCIES) {
    // الرصيد الافتتاحي في دلو عملته — لا يُحوَّل إلى غيرها.
    buckets[currency] = { billedMinor: 0, collectedMinor: 0, openingMinor: openingMinors[currency], dueMinor: 0 };
  }

  const insuranceByCurrency = {} as Record<Currency, number>;
  for (const currency of CURRENCIES) insuranceByCurrency[currency] = 0;

  for (const invoice of invoices) {
    const net = invoiceNet(invoice);
    buckets[invoice.baseCurrency].billedMinor += net;
    if (net > 0 && typeof invoice.insuranceApprovedMinor === "number" && invoice.insuranceApprovedMinor > 0) {
      insuranceByCurrency[invoice.baseCurrency] += Math.min(net, invoice.insuranceApprovedMinor);
    }
  }
  for (const payment of payments) {
    const target = settlementTargetCurrency(payment, payment.invoiceCurrency);
    // (المراجعة النهائية للمال ٣) قاعدة التسوية الواحدة: بمبلغها بعملة الهدف،
    // وبمكافئها الأساسي المسجَّل إن كان الهدف الأساس — والعابر بين أجنبيين
    // فسادٌ يُقال (fail-closed) لا يُخمَّن مكافئه دلوًا أجنبيًّا.
    const value = settlePaymentMinor(payment, target);
    buckets[target].collectedMinor += payment.kind === "refund" ? -value : value;
  }
  for (const currency of CURRENCIES) {
    const bucket = buckets[currency];
    bucket.dueMinor = bucket.openingMinor + bucket.billedMinor - insuranceByCurrency[currency] - bucket.collectedMinor;
  }
  return buckets;
}

/**
 * العملات التي تُعرض لها بطاقة رصيد: كل عملةٍ فيها حركة (افتتاحي أو فوترة أو تحصيل أو
 * متبقٍّ)، والأساسية وحدها حين لا حركة أصلًا («الحساب مسدّد»). فمريضٌ دَينه بالسعودي
 * وحده لا يُعرض له حسابٌ يمنيٌّ مسدّد.
 */
export function activeBalanceCurrencies(balances: Record<Currency, Balance>, base: Currency): Currency[] {
  const active = CURRENCIES.filter((currency) => {
    const bucket = balances[currency];
    return bucket.billedMinor !== 0 || bucket.collectedMinor !== 0 || bucket.openingMinor !== 0 || bucket.dueMinor !== 0;
  });
  return active.length > 0 ? active : [base];
}

/**
 * الدفعات كما يحتاجها حساب الأرصدة متعدد العملات: كل دفعة مع هدف تسويتها.
 *
 * (TD-05 owner review — Finding 5) هدف التسوية بالأولوية: عملة فاتورتها إن
 * رُبطت بفاتورة، وإلا عملة خطتها إن قُيّدت على خطة (الدفعة المقدَّمة قبل
 * الفوترة)، وإلا فهي «على الحساب» بالعملة الأساسية وحده — الدفع الأجنبي بلا
 * فاتورةٍ ولا خطة يُرفض عند الإنشاء، فلا يصل إلى هنا هدفٌ أجنبيٌّ غامض.
 *
 * (المراجعة النهائية للمال ٢) والمرجع يعرف مالكه: خريطتا الفواتير والخطط
 * تحملان { patientId, currency }، والمرجع الذي يخالف مالك الدفعة — وإن كان
 * داخل نطاق التقرير نفسه — فسادُ ربطٍ يُقال، لا هدفٌ يُستعار من مريضٍ آخر.
 *
 * (المراجعة النهائية للمال ٤) ودفعةٌ مقيدة على خطة بلا خريطة خطط مقدَّمة:
 * fail-closed صريح — لا سقوطٌ صامت إلى دلو الأساس ولو سمح النوع بالغياب.
 */
export function toCurrencyPaymentLikes(
  ownerPatientId: number,
  payments: (PaymentLike & {
    invoiceId: number | null;
    planId?: number | null;
    /** (P1-5ب) دفعةٌ تسدّد الرصيد الافتتاحي بهذه العملة — هدف تسويتها دلو تلك العملة. */
    openingCurrency?: Currency | null;
    /** معرّف الدفعة إن توافر — لرسالة الخطأ الدقيقة عند مرجعٍ معلّق. */
    id?: number | null;
  })[],
  invoiceCurrencyById: ReadonlyMap<number, DocumentCurrencyRef>,
  planCurrencyById?: ReadonlyMap<number, DocumentCurrencyRef>,
): CurrencyPaymentLike[] {
  return payments.map((payment) => {
    /* (المراجعة النهائية) المرجع غير الصفري الذي لا تُحلّ عملته = فسادُ ربطٍ
     * يُقال لا يُسقط إلى الأساس بصمت: الدفعات واقعة تاريخية، والفاتورة قد
     * أُلغيت لاحقًا فتُقرأ عملتها من سجلها — أما الغائبة فلا تُخمَّن يمنيًّا.
     * (المرجع الصفري «على الحساب» يبقى بدلو الأساس كما كان دائمًا.) */
    let invoiceCurrency: Currency | null = null;
    if (payment.invoiceId !== null) {
      const resolved = invoiceCurrencyById.get(payment.invoiceId);
      if (resolved === undefined) {
        throw new FinancialCurrencyIntegrityError(
          "دفعة مرتبطة بفاتورة لا تُحلّ عملتها",
          payment.id != null
            ? `#${payment.id} → فاتورة #${payment.invoiceId}`
            : `فاتورة #${payment.invoiceId}`,
          "مرجع غير محلول",
        );
      }
      invoiceCurrency = resolved.currency;
      /* (المراجعة النهائية للمال ٢) ملكية المرجع شرطٌ لا مجرد وجوده: خريطة
       * مجموعة مرضى قد تحلّ فاتورة مريضٍ آخر داخل النطاق، فالملكية تُطابَّق
       * صراحةً — الربط العابر فسادٌ يُقال لا هدفٌ يُستعار. */
      if (resolved.patientId !== ownerPatientId) {
        throw new FinancialCurrencyIntegrityError(
          "دفعة مرتبطة بفاتورة مريضٍ آخر",
          payment.id != null
            ? `#${payment.id} → فاتورة #${payment.invoiceId} (لمريض #${resolved.patientId})`
            : `فاتورة #${payment.invoiceId} (لمريض #${resolved.patientId})`,
          "مرجع عابر للمرضى",
        );
      }
    } else if (payment.planId != null) {
      /* (المراجعة النهائية للمال ٤) الخريطة الغائبة نفسها فسادٌ يُقال — لا
       * يعتمد الحكم على اختيارية النوع وحدها. */
      const resolved = planCurrencyById?.get(payment.planId);
      if (resolved === undefined) {
        throw new FinancialCurrencyIntegrityError(
          planCurrencyById
            ? "دفعة مقيدة على خطة لا تُحلّ عملتها"
            : "دفعة مقيدة على خطة بلا خريطة عملة الخطط",
          payment.id != null
            ? `#${payment.id} → خطة #${payment.planId}`
            : `خطة #${payment.planId}`,
          "مرجع غير محلول",
        );
      }
      /* (المراجعة النهائية للمال ٢) ملكية الخطة تُطابَّق كملكية الفاتورة —
       * والخريطة عبر مجموعة مرضى قد تحلّ خطة غيره داخل النطاق. */
      if (resolved.patientId !== ownerPatientId) {
        throw new FinancialCurrencyIntegrityError(
          "دفعة مقيدة على خطة مريضٍ آخر",
          payment.id != null
            ? `#${payment.id} → خطة #${payment.planId} (لمريض #${resolved.patientId})`
            : `خطة #${payment.planId} (لمريض #${resolved.patientId})`,
          "مرجع عابر للمرضى",
        );
      }
      invoiceCurrency = resolved.currency;
    } else if (payment.openingCurrency) {
      invoiceCurrency = payment.openingCurrency;
    }
    if(payment.settlementAllocation){
      const proof=payment.settlementAllocation;
      if(payment.invoiceId!==proof.sourceInvoiceId||invoiceCurrency!==proof.sourceCurrency
        ||payment.currency!==proof.targetCurrency||payment.amountMinor!==proof.targetMinor
        ||payment.baseAmountMinor!==proof.sourceMinor||(payment.id!=null&&payment.id!==proof.paymentId)){
        throw new FinancialCurrencyIntegrityError("إثبات إعادة تصنيف التسوية غير مطابق",String(payment.id??proof.paymentId),"إثبات التسوية");
      }
      invoiceCurrency=proof.targetCurrency;
    }
    return {
      id: payment.id ?? null,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      exchangeRate: payment.exchangeRate,
      baseAmountMinor: payment.baseAmountMinor,
      kind: payment.kind,
      invoiceCurrency,
    };
  });
}

/**
 * نص أرصدة المريض بكل عملة — سطرٌ لكل عملة ذات نشاط.
 *
 * حين تكون كل الأنشطة بالعملة الأساسية وحدها (الحالة الغالبة) يُعاد سطر واحد
 * كما كان، فلا تتغير شاشةٌ ولا مطبوعة. وحين توجد عملات اتفاق أخرى يظهر كلٌّ منها
 * بسطره الموسوم — لا رقم واحد يمزجها.
 */
export function balancesText(balances: Record<Currency, Balance>): string {
  const active = CURRENCIES.filter((currency) => {
    const bucket = balances[currency];
    return bucket.billedMinor !== 0 || bucket.collectedMinor !== 0
      || bucket.openingMinor !== 0 || bucket.dueMinor !== 0;
  });
  if (active.length === 0) return "الحساب مسدّد";
  if (active.length === 1) return balanceText(balances[active[0]], active[0]);
  return active.map((currency) => {
    const bucket = balances[currency];
    return `${CURRENCY_LABEL[currency]}: ${balanceText(bucket, currency)}`;
  }).join(" · ");
}

/** «على المريض 12,500 ر.ي» / «للمريض 3,000 ر.ي» / «الحساب مسدّد». */
export function balanceText(balance: Balance, base: Currency): string {
  if (balance.dueMinor === 0) return "الحساب مسدّد";
  return balance.dueMinor > 0
    ? `على المريض ${formatMoney(balance.dueMinor, base)}`
    : `للمريض ${formatMoney(-balance.dueMinor, base)}`;
}

export interface ShiftTotals {
  /** ما دخل الصندوق بكل عملة على حدة — لأن الجرد يُعدّ بالورق لا بالمكافئ. */
  byCurrency: Record<Currency, number>;
  baseTotalMinor: number;
  paymentCount: number;
}

/**
 * إجماليات الوردية.
 *
 * الإجمالي بالعملة الأساسية يقول كم دخل، لكن الجرد يُعدّ **بالورق**: من يعدّ الصندوق
 * آخر اليوم يعدّ دولارات ودولارات وريالات كلًّا على حدة. فمقارنة الجرد بالمكافئ
 * الأساسي وحده تجعل كل إغلاق يبدو ناقصًا أو زائدًا بلا سبب.
 */
export function shiftTotals(payments: PaymentLike[]): ShiftTotals {
  const byCurrency: Record<Currency, number> = { YER: 0, SAR: 0, USD: 0 };
  let baseTotalMinor = 0;
  for (const payment of payments) {
    const sign = payment.kind === "refund" ? -1 : 1;
    byCurrency[payment.currency] += sign * payment.amountMinor;
    baseTotalMinor += sign * payment.baseAmountMinor;
  }
  return { byCurrency, baseTotalMinor, paymentCount: payments.length };
}

/** فرق الجرد: المعدود ناقص المتوقَّع، لكل عملة. سالب = نقص. */
export function countDifference(
  expected: Record<Currency, number>,
  counted: Record<Currency, number>,
): Record<Currency, number> {
  return {
    YER: counted.YER - expected.YER,
    SAR: counted.SAR - expected.SAR,
    USD: counted.USD - expected.USD,
  };
}

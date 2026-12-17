// تقريب المال العشري الموحّد (R2-D102، 2026-12-10) + نواة القروش
// الصحيحة (ultimate-money، تدقيق الدقة المالية).
//
// السياسة الموثقة لكل الأسطح (API / SQL / CSV / كشوف / واجهة):
//  - العملة جنيه مصري (EGP)، وحدة صغرى واحدة = القرش = 1/100 جنيه.
//    كل مبلغ مخزّن decimal(*,2) وكل مبلغ معروض/محسوب يُقرَّب
//    لقرشين بقاعدة «النصف لأعلى بعيدًا عن الصفر» — نفس
//    ROUND(numeric, 2) في PostgreSQL حرفيًا، فلا يختلف قرش بين سطح وسطح.
//  - العمولة تُقرَّب لكل طلب/حجز على حدة ثم تُجمع المقرَّبة، لا
//    تُجمع الخام ثم تُقرَّب مرة واحدة (طلبان 10.05 عند 10% =
//    1.01 + 1.01 = 2.02 في كل سطح، لا 2.01).
//  - مثال التثبيت: 10.05 × 10% = 1.005 عشريًا → 1.01 دائمًا.
//  - الاستثناءان الموثقان للتقريب لجنيه كامل (سياسة منتج قائمة،
//    لا تُغيَّر هنا): خصم الكوبون النسبي، وسعر القاعة يوم الخميس
//    بعد نسبة الزيادة. لهما percentOfWholeEgp / markupWholeEgp
//    بنفس قاعدة النصف-لأعلى لكن exact بلا float.
//  - الجمع والطرح والضرب في كمية والنسب كلها على قروش صحيحة
//    (BigInt minor units): لا float في أي خطوة وسيطة. التحويل
//    لرقم JS يحدث مرة واحدة عند الحد (API/DB)، والقيم داخل
//    decimal(12,2) (أقصى عمود مال) قروشها < 2^53 فالتمثيل
//    الرقمي الراجع exact لأقرب قرش.
//  - المدخل النصي (قيمة decimal راجعة من pg/TypeORM كـ string)
//    يُقرأ عشريًا exact من النص نفسه، بلا Number() وسيط. المدخل
//    الرقمي يُقرأ من تمثيله العشري الأقصر String(n) — وهو ما
//    كتبه الإنسان/القاعدة أصلًا (1.005).
//  - المدخل الفاسد/الغائب: الدوال المتساهلة (round2/toPiasters…)
//    ترجع 0 حفاظًا على سلوك `Number(x) || 0` القائم في كل
//    المستدعين؛ من يحتاج رفضًا صريحًا يستخدم parsePiastersStrict
//    (ترجع null) عند حد التحقق، لا يبتلع الخطأ صامتًا.
//
// لماذا لا Math.round(n * 100) / 100؟ لأن 1.005 * 100 في float
// أقل من 100.5 فينزل لـ 1.00، بينما SQL العشري يعطي 1.01
// (عيب R2-D102)؛ وMath.round(50 * 1.15) = 57 بينما exact
// 57.5 → 58. هنا كل الحساب بأرقام صحيحة (BigInt).
//
// ملف نقي بلا أي استيراد وبلا أي مكتبة عشرية خارجية — تستورده
// finance-buckets وrefund-rules وبقية حسابات المال حتى لا توجد
// نسخة ثانية من القاعدة.

/** قروش في الجنيه الواحد (EGP minor units). */
export const EGP_PIASTERS_PER_POUND = 100;
/** خانات عشرية للجنيه في كل أعمدة المال decimal(*,2). */
export const EGP_DECIMAL_SCALE = 2;
/** سقف decimal(10,2) بالقروش: 99,999,999.99 جنيه. */
export const DECIMAL_10_2_MAX_PIASTERS = 9_999_999_999n;
/** سقف decimal(12,2) بالقروش: 9,999,999,999.99 جنيه. */
export const DECIMAL_12_2_MAX_PIASTERS = 999_999_999_999n;

/** مبلغ عند أي حد: رقم، أو نص decimal من القاعدة، أو غائب. */
export type MoneyInput = number | string | null | undefined;

/** فكّ قيمة عشرية لأرقام صحيحة: القيمة = sign × digits × 10^-scale.
 *  null = مدخل فاسد/غير منتهٍ. يقبل الأرقام العربية المشرقية
 *  (٠-٩) والفاصلة العشرية العربية (٫) في النصوص. */
function decimalParts(
  input: MoneyInput,
): { sign: 1 | -1; digits: bigint; scale: number } | null {
  if (input == null) return null;
  let s: string;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    s = String(input); // التمثيل الأقصر: "1.005" / "1e-7" / "1.23e+21"
  } else {
    s = String(input)
      .trim()
      .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
      .replace(/٫/g, '.')
      .replace(/\s+/g, '');
    if (!s) return null;
  }
  const m = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m) return null;
  const intPart = m[2] ?? '';
  const fracPart = m[3] ?? m[4] ?? '';
  const exp = m[5] ? parseInt(m[5], 10) : 0;
  // حارس ضد أسّ عبثي يصنع BigInt عملاقًا (1e999999): أي مبلغ مال
  // حقيقي داخل ±10^15 جنيه؛ ما فوق ذلك فاسد عند هذا الحد.
  if (exp > 30 || exp < -30 || intPart.length > 30) return null;
  return {
    sign: m[1] === '-' ? -1 : 1,
    digits: BigInt(intPart + fracPart || '0'),
    scale: fracPart.length - exp,
  };
}

/** قسمة صحيحة مقرَّبة: النصف لأعلى بعيدًا عن الصفر (denominator > 0). */
function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  const sign = numerator < 0n ? -1n : 1n;
  const abs = numerator < 0n ? -numerator : numerator;
  const q = abs / denominator;
  const r = abs % denominator;
  return sign * (r * 2n >= denominator ? q + 1n : q);
}

/** مبلغ → قروش صحيحة exact، مقرَّبة للقرش (النصف لأعلى بعيدًا
 *  عن الصفر). الفاسد/الغائب = 0n (سلوك `Number(x) || 0` القائم). */
export function toPiasters(input: MoneyInput): bigint {
  const p = decimalParts(input);
  if (!p || p.digits === 0n) return 0n;
  // القروش = القيمة × 100 = digits × 10^(2 - scale)
  const shift = EGP_DECIMAL_SCALE - p.scale;
  const cents =
    shift >= 0
      ? p.digits * 10n ** BigInt(shift)
      : divRoundHalfUp(p.digits, 10n ** BigInt(-shift));
  return BigInt(p.sign) * cents;
}

/** مثل toPiasters لكن الفاسد/الغائب = null لا صفر صامت — لحدود
 *  التحقق التي يجب أن ترفض المدخل بدل ابتلاعه. */
export function parsePiastersStrict(input: MoneyInput): bigint | null {
  if (decimalParts(input) === null) return null;
  return toPiasters(input);
}

/** قروش صحيحة → رقم جنيه للـ API/DB. exact لأقرب قرش ما دامت
 *  القروش < 2^53 (كل أعمدة decimal(12,2) داخل ذلك بكثير). */
export function fromPiasters(piasters: bigint): number {
  return piasters === 0n ? 0 : Number(piasters) / EGP_PIASTERS_PER_POUND;
}

/** قروش → نص عشري ثابت الخانتين «123.45» / «-0.05» (CSV/فواتير):
 *  بلا toFixed وبلا float، فلا يختلف عن قيمة القاعدة. */
export function piastersToString(piasters: bigint): string {
  const sign = piasters < 0n ? '-' : '';
  const abs = piasters < 0n ? -piasters : piasters;
  const pounds = abs / 100n;
  const rest = abs % 100n;
  return `${sign}${pounds.toString()}.${rest.toString().padStart(2, '0')}`;
}

/** مبلغ → نص عشري ثابت الخانتين exact (انظر piastersToString). */
export function formatMoney(input: MoneyInput): string {
  return piastersToString(toPiasters(input));
}

/** قرّب مبلغًا لقرشين: النصف لأعلى بعيدًا عن الصفر (= PG ROUND).
 *  يقبل نص decimal من القاعدة كما يقبل الرقم. */
export function round2(input: MoneyInput): number {
  return fromPiasters(toPiasters(input));
}

/** جمع مبالغ على قروش صحيحة: sumMoney([0.1, 0.2]) = 0.3 exact،
 *  ومجموع مئة ألف قرش = 1000 لا 999.9999999992356. كل مبلغ
 *  يُقرَّب لقرشه أولًا (سياسة السطر-المقرَّب القائمة). */
export function sumMoney(inputs: Iterable<MoneyInput>): number {
  let total = 0n;
  for (const input of inputs) total += toPiasters(input);
  return fromPiasters(total);
}

/** جمع مبلغين exact بالقروش. */
export function addMoney(a: MoneyInput, b: MoneyInput): number {
  return fromPiasters(toPiasters(a) + toPiasters(b));
}

/** طرح مبلغين exact بالقروش (المستحق = المتراكم − المدفوع). */
export function subMoney(a: MoneyInput, b: MoneyInput): number {
  return fromPiasters(toPiasters(a) - toPiasters(b));
}

/** مقارنة مبلغين بالقرش: -1 / 0 / 1. بديل عتبات float من نوع
 *  `x > 0.009` و`Math.abs(a - b) < 0.01` في كود المستحقات. */
export function compareMoney(a: MoneyInput, b: MoneyInput): -1 | 0 | 1 {
  const d = toPiasters(a) - toPiasters(b);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}

/** ضرب مبلغ في معامل عشري exact (كمية، نصف استرداد…) ثم تقريب
 *  للقرش: mulMoney(10.05, 0.5) = 5.03 كما في decimal. */
export function mulMoney(amount: MoneyInput, factor: MoneyInput): number {
  const f = decimalParts(factor);
  if (!f || f.digits === 0n) return 0;
  const cents = toPiasters(amount);
  if (cents === 0n) return 0;
  // الناتج بالقروش = cents × digits × 10^-scale
  const num = cents * BigInt(f.sign) * f.digits;
  const result =
    f.scale <= 0
      ? num * 10n ** BigInt(-f.scale)
      : divRoundHalfUp(num, 10n ** BigInt(f.scale));
  return fromPiasters(result);
}

/** نسبة مئوية من مبلغ، مقرَّبة للقرش exact: percentOf(10.05, 10)
 *  = 1.01. الأساس يُقرَّب لقرشه أولًا (نفس commissionOf القائمة).
 *  النسبة نفسها عشرية exact (12.5%، 0.75%…) لا float. */
export function percentOf(amount: MoneyInput, ratePercent: MoneyInput): number {
  const r = decimalParts(ratePercent);
  if (!r || r.digits === 0n) return 0;
  const cents = toPiasters(amount);
  if (cents === 0n) return 0;
  // الناتج بالقروش = cents × rate / 100
  //               = cents × digits / (100 × 10^scale)
  const num = cents * BigInt(r.sign) * r.digits;
  const result =
    r.scale >= 0
      ? divRoundHalfUp(num, 100n * 10n ** BigInt(r.scale))
      : divRoundHalfUp(num * 10n ** BigInt(-r.scale), 100n);
  return fromPiasters(result);
}

/** نسبة مئوية من مبلغ مقرَّبة لجنيه كامل exact — سياسة خصم
 *  الكوبون النسبي القائمة (whole EGP)، بلا انزلاق float عند
 *  حد النصف: percentOfWholeEgp(36.8, 93.75) = 35 لا 34. */
export function percentOfWholeEgp(
  amount: MoneyInput,
  ratePercent: MoneyInput,
): number {
  const r = decimalParts(ratePercent);
  if (!r || r.digits === 0n) return 0;
  const cents = toPiasters(amount);
  if (cents === 0n) return 0;
  // الناتج بالجنيه = cents/100 × rate/100 = cents × digits / (10000 × 10^scale)
  const num = cents * BigInt(r.sign) * r.digits;
  const pounds =
    r.scale >= 0
      ? divRoundHalfUp(num, 10_000n * 10n ** BigInt(r.scale))
      : divRoundHalfUp(num * 10n ** BigInt(-r.scale), 10_000n);
  return Number(pounds);
}

/** مبلغ + نسبة زيادة٪، مقرَّبًا لجنيه كامل exact — سياسة سعر
 *  قاعة الخميس القائمة: markupWholeEgp(50, 15) = 58 (exact
 *  57.5) لا 57 كما كان Math.round(50 * 1.15) في float. */
export function markupWholeEgp(
  amount: MoneyInput,
  premiumPercent: MoneyInput,
): number {
  const r = decimalParts(premiumPercent);
  const cents = toPiasters(amount);
  if (cents === 0n) return 0;
  if (!r) return Number(divRoundHalfUp(cents, 100n));
  // الناتج بالجنيه = cents/100 × (100 + rate)/100
  // rate = sign×digits×10^-scale → (100 + rate) بسطًا على 10^scale
  const scalePow = 10n ** BigInt(Math.max(0, r.scale));
  const rateNumerator =
    r.scale >= 0
      ? BigInt(r.sign) * r.digits
      : BigInt(r.sign) * r.digits * 10n ** BigInt(-r.scale);
  const factorNumerator = 100n * scalePow + rateNumerator;
  const pounds = divRoundHalfUp(cents * factorNumerator, 10_000n * scalePow);
  return Number(pounds);
}

/** عمولة سطر واحد: المحصّل الصافي × النسبة% مقرَّبة للقرش —
 *  الصيغة الوحيدة للعمولة في كل سطح (نفس ROUND في SQL).
 *  الضرب عشري exact بأرقام صحيحة: لا float في الطريق أصلًا،
 *  فـ 10.05 × 10% = 1.01 كما في PostgreSQL. */
export function commissionOf(
  collected: MoneyInput,
  ratePercent: MoneyInput,
): number {
  return percentOf(collected, ratePercent);
}

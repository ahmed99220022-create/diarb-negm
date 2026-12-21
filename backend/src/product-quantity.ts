/**
 * نوع كمية المنتج (أحمد 2026-12-10 — مرحلة أ-2):
 * - 'limited' كمية محدودة (صيدلية/محل): stock مخزون حقيقي ينقص مع
 *   إنشاء الطلب (حجز عند الإنشاء، وهو تدفق الأقسام القابلة للطلب)،
 *   يقف عند الصفر، ولا بيع فوق المتاح.
 * - 'open' كمية مفتوحة (مطعم): بلا حد — stock يُحفظ كما هو لكنه
 *   لا ينقص ولا يحجب الطلب أبدًا. إيقاف البيع يبقى isAvailable=false.
 *
 * الافتراضي الآمن للبيانات القديمة 'limited': كل منتج موجود قبل
 * العمود كان يخضع لفحص المخزون، فالافتراضي يحفظ السلوك حرفيًا
 * والتاجر يحوّل لاحقًا إلى 'open' إن ناسب نشاطه.
 *
 * الخدمات (kind='service') تُحجز بسعة الحجوزات لا بالمخزون، فتُخزَّن
 * دائمًا 'open' عند الكتابة عبر API الكتالوج.
 *
 * عقد Excel/API: الحقل اسمه quantityType وقيمتاه limited|open،
 * وstock عدد صحيح >= 0 (معناه مخزون فقط عند limited)، وdescription
 * نص الوصف المعروض للعميل (null/فارغ = بلا وصف).
 */
/** حدود طول المنتج الموحدة (إنشاء واحد + تعديل + استيراد Excel):
 *  العمودان varchar بلا حد في القاعدة، فالحدان تطبيقيان بس —
 *  لا تضف length للكيان: synchronize هيحاول يصغّر العمود عند
 *  الإقلاع ويفشل النشر. */
export const PRODUCT_NAME_MAX = 255;
/** ADV3 (stored-XSS closure): a product size is a short label
 *  ('S', 'XL', '52', '38-40', 'مقاس كبير'), never markup. Every
 *  write path (create/update via normalizeSizes, Excel import)
 *  enforces this charset + per-size/count caps server-side; the
 *  frontend also esc()s sizes when rendering the <option>s, so a
 *  legacy/hostile stored value still cannot break out. */
export const PRODUCT_SIZE_MAX = 32;
export const PRODUCT_SIZES_MAX_COUNT = 50;
const PRODUCT_SIZE_RE = /^[\p{L}\p{N}][\p{L}\p{N} .+\-/\u2013\u2014]*$/u;
export function isValidProductSize(size: string): boolean {
  return (
    size.length >= 1 &&
    size.length <= PRODUCT_SIZE_MAX &&
    PRODUCT_SIZE_RE.test(size)
  );
}
export const PRODUCT_SIZE_INVALID_MESSAGE_AR =
  'المقاس شكله مش مظبوط — اكتب مقاسات قصيرة بس زي S أو XL أو 52 أو 38-40، من غير رموز أو علامات.';
export const PRODUCT_DESCRIPTION_MAX = 2000;

export type QuantityType = 'limited' | 'open';
/** R3-D201 — حد الكمية الموحّد: نفس حد مخزون Excel القائم
 *  (1,000,000) يسري على كمية بند الطلب والمخزون اليدوي، فلا
 *  كمية خيالية تصل لقاعدة البيانات وتنفجر numeric overflow 500. */
export const MAX_QUANTITY = 1000000;
/** سقف إجمالي الطلب = سقف عمود numeric(10,2) نفسه؛ فوقه رفض
 *  عربي 400 قبل أي كتابة (كمية ضمن الحد × سعر كبير). */
export const MAX_ORDER_TOTAL_EGP = 99999999.99;
/** Food-extra F-14: kilo/liter quantities may be fractional (0.5 kg)
 *  in 0.001 steps; piece/pack stay whole (enforced per product unit
 *  at order time — this is the unit-blind outer bound). */
export function quantityWithinLimit(quantity: unknown): boolean {
  return (
    typeof quantity === 'number' &&
    Number.isFinite(quantity) &&
    quantity > 0 &&
    quantity <= MAX_QUANTITY &&
    Math.abs(quantity * 1000 - Math.round(quantity * 1000)) < 1e-6
  );
}
export const FRACTIONAL_UNITS = ['kilo', 'liter'] as const;
export function quantityValidForUnit(
  quantity: unknown,
  unit: string | null | undefined,
): boolean {
  if (!quantityWithinLimit(quantity)) return false;
  if ((FRACTIONAL_UNITS as readonly string[]).includes(unit ?? ''))
    return (quantity as number) >= 0.05;
  return Number.isInteger(quantity) && (quantity as number) >= 1;
}
const round3 = (n: number) => Math.round(n * 1000) / 1000;
export function orderTotalWithinLimit(total: number): boolean {
  return Number.isFinite(total) && total >= 0 && total <= MAX_ORDER_TOTAL_EGP;
}
export const QUANTITY_TYPES: QuantityType[] = ['limited', 'open'];

export function normalizeQuantityType(
  input: unknown,
  kind?: string | null,
): QuantityType {
  if (kind === 'service') return 'open';
  return input === 'open' ? 'open' : 'limited';
}

export function isOpenQuantity(p: { quantityType?: string | null }): boolean {
  return p.quantityType === 'open';
}

/** هل يمكن تلبية quantity الآن؟ المفتوح دائمًا نعم (isAvailable فحص منفصل). */
export function canFulfillQuantity(
  p: { quantityType?: string | null; stock: number },
  quantity: number,
): boolean {
  if (isOpenQuantity(p)) return true;
  return round3(Number(p.stock)) >= round3(quantity);
}

/**
 * حركة مخزون واحدة: delta موجب = حجز/بيع ينقص، سالب = إرجاع يزيد.
 * ترجع المخزون الجديد أو null لو الحركة ممنوعة (تجاوز الصفر عند
 * المحدود). المفتوح لا يتحرك أبدًا ويرجع مخزونه كما هو.
 * snapshotType = نوع الكمية وقت إنشاء بند الطلب (للإرجاع الصحيح حتى
 * لو التاجر غيّر نوع المنتج بعد الطلب).
 */
export function applyStockDelta(
  p: { quantityType?: string | null; stock: number },
  delta: number,
  snapshotType?: string | null,
): number | null {
  const type = snapshotType ?? p.quantityType;
  if (type === 'open') return Number(p.stock);
  const next = round3(Number(p.stock) - delta);
  return next < 0 ? null : next;
}

/** نفاد فعلي للعميل: محدود ومخزونه صفر، أو موقوف isAvailable. */
export function isQuantityOut(p: {
  quantityType?: string | null;
  stock: number;
  isAvailable: boolean;
}): boolean {
  if (!p.isAvailable) return true;
  return !isOpenQuantity(p) && p.stock <= 0;
}

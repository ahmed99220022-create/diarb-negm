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
export const PRODUCT_DESCRIPTION_MAX = 2000;

export type QuantityType = 'limited' | 'open';
/** R3-D201 — حد الكمية الموحّد: نفس حد مخزون Excel القائم
 *  (1,000,000) يسري على كمية بند الطلب والمخزون اليدوي، فلا
 *  كمية خيالية تصل لقاعدة البيانات وتنفجر numeric overflow 500. */
export const MAX_QUANTITY = 1000000;
/** سقف إجمالي الطلب = سقف عمود numeric(10,2) نفسه؛ فوقه رفض
 *  عربي 400 قبل أي كتابة (كمية ضمن الحد × سعر كبير). */
export const MAX_ORDER_TOTAL_EGP = 99999999.99;
export function quantityWithinLimit(quantity: unknown): boolean {
  return (
    Number.isInteger(quantity) &&
    (quantity as number) >= 1 &&
    (quantity as number) <= MAX_QUANTITY
  );
}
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
  return p.stock >= quantity;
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
  if (type === 'open') return p.stock;
  const next = p.stock - delta;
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

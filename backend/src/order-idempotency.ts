// R3-D503 — بصمة محتوى نية الشراء لمفتاح idempotency.
//
// العقد: نفس العميل + نفس المفتاح + نفس المحتوى = الطلب الأصلي
// (إعادة إرسال آمنة مهما تزامنت أو تأخرت، وحتى لو أُلغي الطلب
// الأصلي يرجع الملغي كما هو — عقد R2). نفس المفتاح + محتوى مختلف
// (أصناف/عنوان/ملاحظة/كوبون/طريقة دفع/هاتف…) = 409 عربي صريح
// يطلب محاولة شراء جديدة، بدل رجوع الطلب الأصلي بصمت فيظن العميل
// أن تغييره اتطبق وهو لم يُطبق.
//
// البصمة SHA-256 على محتوى مُطبَّع (canonical) من جسم الطلب نفسه،
// تُحفظ على الطلب وقت الإنشاء (idempotencyFingerprint) فلا تتأثر
// بتعديل لاحق على الطلب (تعديل أصناف/اختيار طريقة دفع روشتة).
// طلبات قديمة بمفتاح وبلا بصمة (قبل R3-D503) تُقارن بحقولها
// المخزنة وأصنافها (legacy*MatchesContent) بنفس العقد.
//
// المستبعد عمدًا: deliveryGroupId — الواجهة تولّده لكل نافذة شراء،
// فإعادة فتح النافذة بنفس السلة والمفتاح بعد رد مفقود مجموعةٌ
// جديدة ونيةٌ واحدة؛ إدخاله كان سيحوّل إعادة الإرسال المشروعة
// إلى 409. والسعر/الإجمالي مستبعدان لأنهما مشتقان خادميًا من
// الأصناف — تغيّر سعر منتج بين محاولتين لا يغيّر نية العميل.
// وحدة نقية بلا Nest/DB حتى تغطيها اختبارات وحدة مباشرة.
import { createHash } from 'crypto';

export const IDEMPOTENCY_CONTENT_CONFLICT_MESSAGE_AR =
  'مفتاح عدم التكرار ده اتستخدم قبل كده لطلب بمحتوى مختلف — التغيير اللي عملته ما اتطبقش على الطلب الأصلي. ابدأ عملية شراء جديدة عشان يتعمل طلب جديد بمحتواك الحالي.';

export interface OrderIdempotencyInput {
  vendorId?: unknown;
  items?: Array<{
    productId?: unknown;
    quantity?: unknown;
    size?: unknown;
    extras?: unknown;
  }> | null;
  addressId?: unknown;
  deliveryPhone?: unknown;
  deliveryLat?: unknown;
  deliveryLng?: unknown;
  deliveryType?: unknown;
  paymentMethod?: unknown;
  place?: unknown;
  notes?: unknown;
  rxImageDataUrl?: unknown;
  couponCode?: unknown;
  useWalletCredit?: unknown;
}

export interface OpenRequestIdempotencyInput {
  requestText?: unknown;
  shopName?: unknown;
  addressId?: unknown;
  place?: unknown;
  deliveryPhone?: unknown;
}

/** شكل الطلب المخزن اللازم لمقارنة legacy (بلا بصمة). */
export interface StoredOrderForIdempotency {
  vendorId?: string | null;
  isOpenRequest?: boolean | null;
  addressId?: string | null;
  deliveryPhone?: string | null;
  deliveryLat?: number | string | null;
  deliveryLng?: number | string | null;
  deliveryType?: string | null;
  paymentMethod?: string | null;
  place?: string | null;
  notes?: string | null;
  rxImageDataUrl?: string | null;
  couponCode?: string | null;
  walletCreditApplied?: number | string | null;
  openRequestText?: string | null;
  shopName?: string | null;
}

export interface StoredOrderItemForIdempotency {
  productId?: string | null;
  quantity?: number | string | null;
  size?: string | null;
  extras?: Array<{ code?: string }> | null;
}

const text = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s ? s : null;
};
/** نفس تطبيع common.normalizeEgyptianPhone (مسافات/شرط/أقواس تتشال). */
const phone = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.replace(/[\s\-()]/g, '').trim() : '';
  return s ? s : null;
};
const coord = (v: unknown): number | null => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  // عمود decimal(10,7): التطبيع لنفس الدقة المخزنة.
  return Number.isFinite(n) ? Math.round(n * 1e7) / 1e7 : null;
};
const sha256 = (s: string): string =>
  createHash('sha256').update(s, 'utf8').digest('hex');

function canonicalItems(
  items: OrderIdempotencyInput['items'],
): Array<
  [string, number, string | null] | [string, number, string | null, string[]]
> {
  return (Array.isArray(items) ? items : [])
    .map((it) => {
      const base: [string, number, string | null] = [
        typeof it?.productId === 'string' ||
        typeof it?.productId === 'number' ||
        typeof it?.productId === 'bigint'
          ? String(it.productId)
          : '',
        Number(it?.quantity),
        text(it?.size),
      ];
      // Design216 ease (a): extras codes are content — same key with
      // different extras is a different intent (409), not a replay.
      // No extras keeps the legacy 3-tuple so pre-existing
      // fingerprints still replay instead of conflicting.
      const extras = (
        Array.isArray(it?.extras)
          ? it.extras.map((x) => String(x).trim()).filter(Boolean)
          : []
      ).sort();
      return extras.length
        ? ([...base, extras] as [string, number, string | null, string[]])
        : base;
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function canonicalOrder(dto: OrderIdempotencyInput) {
  const deliveryType = text(dto.deliveryType) ?? 'delivery';
  const pickup = deliveryType === 'pickup';
  return {
    v: 1,
    kind: 'order',
    vendorId: text(dto.vendorId),
    items: canonicalItems(dto.items),
    addressId: text(dto.addressId),
    deliveryPhone: phone(dto.deliveryPhone),
    // إحداثيات الاستلام من المحل يتجاهلها الخادم أصلًا فلا تدخل.
    deliveryLat: pickup ? null : coord(dto.deliveryLat),
    deliveryLng: pickup ? null : coord(dto.deliveryLng),
    deliveryType,
    paymentMethod: text(dto.paymentMethod),
    place: text(dto.place),
    notes: text(dto.notes),
    rxImageSha256: text(dto.rxImageDataUrl)
      ? sha256(String(dto.rxImageDataUrl))
      : null,
    // أكواد الكوبونات تُخزن كبيرة الحروف — «diarb10» هي «DIARB10».
    couponCode: text(dto.couponCode)?.toUpperCase() ?? null,
    useWalletCredit: dto.useWalletCredit !== false,
  };
}

function canonicalOpenRequest(dto: OpenRequestIdempotencyInput) {
  return {
    v: 1,
    kind: 'open-request',
    requestText: text(dto.requestText),
    shopName: text(dto.shopName),
    addressId: text(dto.addressId),
    place: text(dto.place),
    deliveryPhone: phone(dto.deliveryPhone),
  };
}

/** بصمة محتوى طلب شراء (تُحفظ على الطلب وتُقارن عند إعادة المفتاح). */
export function orderIdempotencyFingerprint(
  dto: OrderIdempotencyInput,
): string {
  return sha256(JSON.stringify(canonicalOrder(dto)));
}

/** بصمة محتوى طلب مفتوح «اطلب أي حاجة» — نفس العقد. */
export function openRequestIdempotencyFingerprint(
  dto: OpenRequestIdempotencyInput,
): string {
  return sha256(JSON.stringify(canonicalOpenRequest(dto)));
}

/**
 * طلب قديم بمفتاح وبلا بصمة: هل محتواه المخزن هو نفس محتوى
 * الإرسال الحالي؟ تساهلات الاشتقاق الخادمي فقط:
 * - place غائب في الإرسال مع نفس addressId: المخزن مشتق من
 *   العنوان نفسه، فلا اختلاف.
 * - paymentMethod غائب وطلب روشتة بلا أصناف: الطريقة اختيرت
 *   لاحقًا بعد التسعير، فلا اختلاف.
 * - useWalletCredit لا يُعرف من الصف القديم إلا لو طُبّق رصيد
 *   فعلًا (ساعتها «false» الحالية محتوى مختلف يقينًا).
 */
export function legacyOrderMatchesContent(
  prior: StoredOrderForIdempotency,
  priorItems: StoredOrderItemForIdempotency[],
  dto: OrderIdempotencyInput,
): boolean {
  if (prior.isOpenRequest) return false;
  const want = canonicalOrder(dto);
  const storedItems = canonicalItems(
    priorItems.map((it) => ({
      productId: it.productId ?? undefined,
      quantity: it.quantity ?? undefined,
      size: it.size ?? undefined,
      extras: (it.extras ?? []).map((x) => x.code).filter(Boolean),
    })),
  );
  if (JSON.stringify(storedItems) !== JSON.stringify(want.items)) return false;
  if ((prior.vendorId ?? null) !== want.vendorId) return false;
  if ((prior.addressId ?? null) !== want.addressId) return false;
  if (phone(prior.deliveryPhone) !== want.deliveryPhone) return false;
  if (coord(prior.deliveryLat) !== want.deliveryLat) return false;
  if (coord(prior.deliveryLng) !== want.deliveryLng) return false;
  if ((text(prior.deliveryType) ?? 'delivery') !== want.deliveryType)
    return false;
  const storedMethod = text(prior.paymentMethod);
  if (
    storedMethod !== want.paymentMethod &&
    !(want.paymentMethod === null && storedItems.length === 0)
  )
    return false;
  const storedPlace = text(prior.place);
  if (
    storedPlace !== want.place &&
    !(want.place === null && want.addressId !== null)
  )
    return false;
  if (text(prior.notes) !== want.notes) return false;
  const storedRx = text(prior.rxImageDataUrl)
    ? sha256(String(prior.rxImageDataUrl))
    : null;
  if (storedRx !== want.rxImageSha256) return false;
  if ((text(prior.couponCode)?.toUpperCase() ?? null) !== want.couponCode) {
    return false;
  }
  if (!want.useWalletCredit && Number(prior.walletCreditApplied ?? 0) > 0) {
    return false;
  }
  return true;
}

/** طلب مفتوح قديم بمفتاح وبلا بصمة — نفس تساهل place المشتق. */
export function legacyOpenRequestMatchesContent(
  prior: StoredOrderForIdempotency,
  dto: OpenRequestIdempotencyInput,
): boolean {
  if (!prior.isOpenRequest) return false;
  const want = canonicalOpenRequest(dto);
  if (text(prior.openRequestText) !== want.requestText) return false;
  if (text(prior.shopName) !== want.shopName) return false;
  if ((prior.addressId ?? null) !== want.addressId) return false;
  if (phone(prior.deliveryPhone) !== want.deliveryPhone) return false;
  const storedPlace = text(prior.place);
  if (
    storedPlace !== want.place &&
    !(want.place === null && want.addressId !== null)
  )
    return false;
  return true;
}

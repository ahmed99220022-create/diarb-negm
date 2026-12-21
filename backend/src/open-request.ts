// «اطلب أي حاجة» — طلب مفتوح من أي محل مش مسجل (مقترح المميزات
// better-features-PROPOSAL.md، القسم (ب) فكرة 1).
//
// قواعد صارمة، بلا استثناء:
// - كاش عند التسليم بس — مفيش خصم من محفظة ولا دفع إلكتروني أبدًا.
// - أجرة التوصيل هي الرسوم الثابتة حسب المنطقة (نفس قواعد رسوم
//   التوصيل — deliveryFeeForPlace)، بلا مزاد وبلا تفاوض.
// - المندوب يشتري بفلوسه ويسجّل المبلغ اللي دفعه فعلًا؛ المبلغ يظهر
//   للعميل قبل/عند التسليم عشان مفيش مفاجأة.
// - العميل يقدر يلغي قبل ما المندوب يشتري — وبعد الشراء مينفعش.
//
// ملف نقي بلا استيرادات (زي delivery-math.ts): اختبارات الوحدة
// (jest بوحدة src) مبتقدرش تستورد @nestjs/typeorm، فأي منطق لازم
// يتغطى وحدةً يعيش هنا.

import { round2 } from './money';

/** حدود نص الطلب واسم المحل/المكان. */
export const OPEN_REQUEST_TEXT_MIN = 3;
export const OPEN_REQUEST_TEXT_MAX = 500;
export const OPEN_REQUEST_SHOP_MIN = 2;
export const OPEN_REQUEST_SHOP_MAX = 120;

/** أقصى مبلغ شراء يسجّله المندوب لمشوار واحد (جنيه) — سقف ضد
 *  خطأ إدخال أو إساءة، مش سعر: أي مبلغ حقيقي تحته مقبول. */
export const OPEN_REQUEST_MAX_PURCHASE_EGP = 1000000;

/** نص الطلب صالح؟ (3–500 حرف بعد القصّ). */
// نص طلب «اطلب أي حاجة» صالح (٣–٥٠٠ حرف)؟
export function isValidOpenRequestText(text: unknown): boolean {
  return (
    typeof text === 'string' &&
    text.trim().length >= OPEN_REQUEST_TEXT_MIN &&
    text.trim().length <= OPEN_REQUEST_TEXT_MAX
  );
}

/** اسم المحل/المكان صالح؟ (2–120 حرف بعد القصّ). */
// اسم المحل/المكان صالح (٢–١٢٠ حرف)؟
export function isValidOpenRequestShop(shop: unknown): boolean {
  return (
    typeof shop === 'string' &&
    shop.trim().length >= OPEN_REQUEST_SHOP_MIN &&
    shop.trim().length <= OPEN_REQUEST_SHOP_MAX
  );
}

/** مبلغ الشراء اللي سجّله المندوب صالح؟ رقم موجب حتى السقف. */
// مبلغ الشراء اللي دفعه المندوب صالح (موجب وتحت السقف)؟
export function isValidPurchaseAmount(amount: unknown): boolean {
  return (
    typeof amount === 'number' &&
    Number.isFinite(amount) &&
    amount > 0 &&
    amount <= OPEN_REQUEST_MAX_PURCHASE_EGP
  );
}

/** الكاش المستحق عند التسليم: ثمن الحاجة اللي دفعها المندوب فعلًا
 *  (صفر قبل ما يشتري — العميل لسه مدفعش حاجة) + أجرة التوصيل
 *  الثابتة حسب المنطقة. ده المبلغ الوحيد اللي بيتحرك في الطلب ده —
 *  مفيش أونلاين ومفيش محفظة. */
// الكاش اللي يدفعه العميل للمندوب عند التسليم: ثمن الحاجة + الأجرة الثابتة.
export function cashTotalDue(
  purchaseAmount: number | null | undefined,
  deliveryFee: number | null | undefined,
): number {
  const purchase =
    typeof purchaseAmount === 'number' &&
    Number.isFinite(purchaseAmount) &&
    purchaseAmount > 0
      ? purchaseAmount
      : 0;
  const fee =
    typeof deliveryFee === 'number' &&
    Number.isFinite(deliveryFee) &&
    deliveryFee > 0
      ? deliveryFee
      : 0;
  return round2(purchase + fee);
}

/** حالات الطلب المفتوح اللي الإلغاء مسموح فيها: مفتوح بلا مندوب
 *  ('new') أو مع مندوب لسه مشتراش ('with_courier') — وبعد الشراء
 *  الإلغاء ممنوع (المندوب دفع من جيبه بالفعل). */
// يقدر العميل يلغي الطلب المفتوح؟ (قبل الشراء بس — بعد ما المندوب يدفع مينفعش)
export function canCancelOpenRequest(
  status: string,
  purchased: boolean,
): boolean {
  if (purchased) return false;
  return status === 'new' || status === 'with_courier';
}

/** المندوب يقدر يسجّل/يعدّل مبلغ الشراء؟ لازم يكون هو المندوب
 *  المسند إليه والمهمة في 'accepted' أو 'picked_up' (قبل ما يطلع
 *  «في الطريق»)، والطلب لسه متسلمش ولا اتلغى. */
// يقدر المندوب يسجّل مبلغ الشراء دلوقتي؟ (مسند إليه، وقبل ما يطلع في الطريق)
export function canRecordPurchase(
  deliveryStatus: string,
  orderStatus: string,
): boolean {
  if (orderStatus === 'delivered' || orderStatus === 'cancelled') return false;
  return deliveryStatus === 'accepted' || deliveryStatus === 'picked_up';
}

/** عتبة مبلغ الشراء اللي فوقها صورة إيصال المحل إجبارية — مبلغ
 *  كبير بلا دليل كان يواجه العميل عند الباب برقم ما وافقش عليه. */
export const OPEN_REQUEST_RECEIPT_REQUIRED_ABOVE_EGP = 10000;

/** قاعدة تسجيل/تعديل مبلغ الشراء (إصلاح عدائية التوصيل 2026-12-21):
 *  - مبلغ فوق العتبة لازم صورة إيصال.
 *  - تعديل مبلغ مسجل أصلًا: الزيادة مسموحة قبل الاستلام بس
 *    ('accepted') وبصورة إيصال؛ بعد الاستلام ('picked_up') التصحيح
 *    نزولًا أو تثبيتًا بس — الزيادة بعد ما المندوب استلم ممنوعة.
 *  بيرجع رسالة الرفض العربية أو null لو مسموح. */
export function purchaseAmountRejection(args: {
  amount: number;
  previousAmount: number | null | undefined;
  deliveryStatus: string;
  hasReceiptPhoto: boolean;
}): string | null {
  const prev =
    args.previousAmount != null && Number.isFinite(Number(args.previousAmount))
      ? Number(args.previousAmount)
      : null;
  if (
    args.amount > OPEN_REQUEST_RECEIPT_REQUIRED_ABOVE_EGP &&
    !args.hasReceiptPhoto
  ) {
    return `مبلغ شراء أكبر من ${OPEN_REQUEST_RECEIPT_REQUIRED_ABOVE_EGP} جنيه لازم صورة إيصال المحل معاه`;
  }
  if (prev != null && args.amount > prev) {
    if (args.deliveryStatus !== 'accepted') {
      return 'ماينفعش تزوّد مبلغ الشراء بعد الاستلام — التصحيح بعد الاستلام نزولًا بس، أو تواصل مع الإدارة';
    }
    if (!args.hasReceiptPhoto) {
      return 'زيادة مبلغ شراء مسجل أصلًا لازم صورة إيصال المحل معاها';
    }
  }
  return null;
}

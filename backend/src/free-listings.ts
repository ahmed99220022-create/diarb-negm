// قاعدة أحمد 2026-12-11 19:36 +03 — الإعلانان المجانيان للعميل:
// أي عميل يقدر ينشر إعلان لشقة/أرض/عقار/سيارة مستعملة مرتين من غير
// تفعيل صلاحيات التاجر — يعلن بس ويجيله إشعارات لو حد رد عليه. بعد
// المرتين السيستم يطلب منه يبعت طلب إنه يكون تاجر لتفعيل صلاحيات
// التاجر ويعرّفه الخطوات بشرح واضح بالعربي خطوة خطوة داخل التطبيق.
//
// تفسير موثّق (الأقل إزعاجًا، متسق مع نص «مرتين»):
// - العدّاد مشترك بين الفئتين: مرتين إجمالًا للعميل غير التاجر،
//   مش مرتين لكل فئة (عقار + سيارة مستعملة = خلصت المرتين).
// - النطاق: عقارات بأنواعها (شقة/أرض/عقار/محل/مكتب + قسم العقارات)
//   وسيارات مستعملة بس — السيارات الجديدة خارج النطاق (تفضل على
//   قاعدتها القائمة)، وباقي المبوبة المدفوعة D-05 لا تتأثر.
// - الإعلان المرفوض/المحظور لا يستهلك مرة (العميل ما نشرش فعليًا)؛
//   المعلّق للمراجعة والمعتمَد (حتى بعد انتهاء مدته) والموقوف يستهلك،
//   وحذفه لا يعيد فتح المرة: deleteAd يكتب tombstone في audit_log
//   داخل معاملة الحذف وassertFreeListingsLimit يعدّه (منع إغراق
//   قائمة المراجعة ثم الحذف وإعادة النشر بلا حد).
// - التاجر المفعّلة صلاحياته (نشاط معتمَد وصلاحياته شغالة) خارج
//   الحد تمامًا — يكمل نشر بلا حد المرتين حسب اشتراكه/عمولته.
// دوال نقية بلا imports عشان اختبارات الوحدة تغطيها.

export const FREE_LISTINGS_LIMIT = 2;

/** أنواع العقارات في نطاق القاعدة (نموذج العقارات + أنواع المبوبة
 *  العقارية). */
export const FREE_ESTATE_AD_TYPES: string[] = [
  'شقة للبيع',
  'شقة للإيجار',
  'أرض للبيع',
  'محل للإيجار',
  'مكتب إداري',
  'عقارات',
  'أراضي',
  'محلات',
];

/** نوع السيارة المستعملة بس — «سيارات جديدة» خارج النطاق. */
export const USED_CAR_AD_TYPE = 'سيارات ومركبات';
export const NEW_CAR_AD_TYPE = 'سيارات جديدة';

export interface FreeListingShape {
  adType?: string | null;
  targetSectionId?: string | null;
  kind?: string | null;
  status?: string | null;
}

/** هل الإعلان داخل نطاق قاعدة المرتين؟ (قوائم listing بس — الحملات
 *  الممولة لتاجر أصلًا وخارج القاعدة.) */
export function isFreeTwoScope(
  ad: FreeListingShape,
  estateCatId?: string | null,
  carsCatId?: string | null,
): boolean {
  if (ad.kind != null && ad.kind !== 'listing') return false;
  if (ad.adType && FREE_ESTATE_AD_TYPES.includes(ad.adType)) return true;
  if (estateCatId && ad.targetSectionId === estateCatId) return true;
  if (ad.adType === USED_CAR_AD_TYPE) return true;
  // قسم السيارات بلا نوع صريح «جديدة» = إعلان بيع مستعملة (نموذج
  // السيارات دايمًا بيبعت النوع؛ غيابه ما يفتحش باب تجاوز بالحذف).
  if (
    carsCatId &&
    ad.targetSectionId === carsCatId &&
    ad.adType !== NEW_CAR_AD_TYPE
  )
    return true;
  return false;
}

/** عدّ مرات العميل المستهلكة من إعلاناته الحية في النطاق.
 *  المرفوض/المحظور لا يستهلك؛ المحذوف المستهلِك يعدّه tombstone
 *  الـ audit في assertFreeListingsLimit (مش هنا). */
/** صف إعلان كامل بما يكفي لحكم الاستهلاك وكتابة tombstone. */
export interface FreeTwoAdShape extends FreeListingShape {
  id?: string | null;
  createdById?: string | null;
  vendorId?: string | null;
  titleAr?: string | null;
}

/** هل الصف الحي يستهلك خانة مجانية الآن؟ kind=null (صف قديم قبل
 *  عمود kind) شاهد مثل kind='listing' بالضبط؛ campaign/أي kind آخر
 *  لا يستهلك. المرفوض/المحظور لا يستهلك (قاعدة صريحة: لم يُنشر). */
export function isFreeTwoConsuming(
  ad: FreeTwoAdShape,
  estateCatId?: string | null,
  carsCatId?: string | null,
): boolean {
  return (
    !!ad.createdById &&
    ad.status !== 'rejected' &&
    ad.status !== 'banned' &&
    isFreeTwoScope(ad, estateCatId, carsCatId)
  );
}

/** مرشح tombstone عند حذف جماعي/cascade بلا معرفة قسمي العقارات/
 *  السيارات: أي صف listing أو kind=null غير مرفوض/محظور بمنشئ.
 *  الحسم الدقيق للنطاق عند العدّ في assertFreeListingsLimit من
 *  details المحفوظة، فلا يستهلك صف خارج النطاق خطأ. */
export function mayConsumeFreeTwo(ad: FreeTwoAdShape): boolean {
  return (
    !!ad.createdById &&
    (ad.kind == null || ad.kind === 'listing') &&
    ad.status !== 'rejected' &&
    ad.status !== 'banned'
  );
}

/** صف audit الذي يبقي الخانة مستهلَكة بعد حذف الصف أو انتقاله
 *  لمرفوض/محظور بعد اعتماد/إيقاف. action='ad.deleted' للحذف،
 *  و'ad.free_two_consumed' لانتقال الحالة؛ العدّ يوحّد بالـresourceId
 *  فلا ازدواج لو اجتمعا على نفس الإعلان. */
export function freeTwoAuditRow(
  actorId: string,
  ad: FreeTwoAdShape,
  action: 'ad.deleted' | 'ad.free_two_consumed',
) {
  return {
    actorId,
    action,
    resourceType: 'ad_campaign',
    resourceId: ad.id ?? undefined,
    resourceName: ad.titleAr ?? null,
    details: {
      vendorId: ad.vendorId ?? null,
      titleAr: ad.titleAr ?? null,
      createdById: ad.createdById,
      kind: ad.kind ?? null,
      adType: ad.adType ?? null,
      targetSectionId: ad.targetSectionId ?? null,
      status: ad.status ?? null,
      freeTwoConsumed: true,
    },
  };
}

export function countFreeListingsUsed(
  ads: FreeListingShape[],
  estateCatId?: string | null,
  carsCatId?: string | null,
): number {
  return ads.filter(
    (a) =>
      isFreeTwoScope(a, estateCatId, carsCatId) &&
      a.status !== 'rejected' &&
      a.status !== 'banned',
  ).length;
}

/** شرح الخطوات بالعربي خطوة خطوة — نفس النص في رسالة المنع الخادمية
 *  وشاشة الواجهة، عشان العميل يعرف يعمل إيه بالظبط. */
export const FREE_LISTINGS_LIMIT_STEPS_AR: string[] = [
  'اضغط زر «ابعت طلب إنك تكون تاجر» اللي تحت الشرح ده (أو من حسابك: «أنا صاحب نشاط — أريد الإعلان عن منتجاتي»).',
  'اكتب اسم نشاطك واختار قسمه (عقارات أو سيارات مستعملة) وحط رقم موبايلك ومنطقتك وموقع نشاطك، وبعدين اضغط «إرسال الرسالة لمالك المنصة».',
  'مالك المنصة هيراجع طلبك ويحدد لك الاشتراك الشهري و/أو نسبة العمولة (ممكن يكونوا صفر) أو يديلك فترة تجربة.',
  'هيجيلك إشعار بالشروط — اضغط «موافق» من الإشعار، ولو فيه اشتراك هتظهر لك بيانات دفع المالك: ادفع وابعت رقم الإيصال أو صورته.',
  'أول ما المالك يؤكد الاستلام (أو على طول لو الشروط صفر/تجربة) تتفعّل صلاحيات التاجر، وتقدر تنشر إعلاناتك من غير حد المرتين حسب اشتراكك/عمولتك.',
];

export const FREE_LISTINGS_LIMIT_MESSAGE_AR =
  'خلصت مرتين النشر المجاني من غير تفعيل صلاحيات التاجر (إعلانات الشقق والأراضي والعقارات والسيارات المستعملة). ' +
  'عشان تكمل نشر، ابعت طلب إنك تكون تاجر لتفعيل صلاحيات التاجر. الخطوات: ' +
  FREE_LISTINGS_LIMIT_STEPS_AR.map((s, i) => `${i + 1}) ${s}`).join(' ');

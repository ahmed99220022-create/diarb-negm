/** R35 (Ordering D5 / settings C-D2 / sections 21) — the ONE place for
 *  the commission-rate rules, so the backend, the approval flow and the
 *  reports can never disagree about them.
 *
 *  The model (Ahmed 2026-11-26, fixed at 10%, adjustable any time,
 *  owner-only): commission accrues ONLY where money is collected
 *  in-app (online product orders + car-rental bookings). Ahmed
 *  2026-12-09: the owner may set ANY % on ANY section (the D-8
 *  gate in setVendorTerms is gone) — on sections with no accruing
 *  transactions the % is stored as his chosen term but accrues 0.
 *  The global rate is the server-side DEFAULT for a buy-online vendor
 *  approved without an explicit % (persisted in AppConfig key
 *  `global_commission_rate`, { percent }, seeded at 10, editable via
 *  POST /admin/config). It is applied ONCE, at approval time
 *  (CatalogService.applyCommissionDefault), and written into the
 *  vendor's STORED commissionPercent — the stored % is the truth
 *  everywhere (admin reports, commission owed, frontend), so changing
 *  the global rate affects future approvals only, never a vendor whose
 *  % the owner already set (including an explicit 0). Vendors approved
 *  before R35 keep their stored 0: the old column default (0) is
 *  indistinguishable from an owner-set 0, so no retroactive change is
 *  safe — the owner sets those from the terms UI. */
export const ORDER_CATEGORY_SLUGS = [
  'restaurants',
  'fashion',
  'mobiles',
  'pharmacies',
  'supermarkets',
  'shops',
] as const;

export const DEFAULT_GLOBAL_COMMISSION_RATE = 10;

export const GLOBAL_COMMISSION_RATE_KEY = 'global_commission_rate';

/** R65 — per-vendor revenue model (Ahmed 2026-12-06: subscription
 *  AND commission both exist; the OWNER chooses per vendor). One
 *  model per vendor row:
 *  - 'subscription' — subscription dues accrue, commission NEVER
 *    accrues (effective % = 0 in reports and in owed);
 *  - 'commission' — NO subscription row / dues / reminders /
 *    suspension; commission accrues on buy-online orders (+ car
 *    rental bookings) only;
 *  - 'both' — both accrue.
 *  Ahmed 2026-12-09: the model is the owner's free choice for
 *  EVERY vendor in EVERY section (subscription / commission /
 *  both, any amount may be 0) — the old booking-section gate is
 *  gone. Default for used/new/workshop cars (and other no-payment
 *  sections) is 'subscription' with commission 0.
 *  Default 'subscription' = today's behaviour for every existing
 *  vendor (added by synchronize, no SQL migration). */
export const REVENUE_MODELS = ['subscription', 'commission', 'both'] as const;
export type RevenueModel = (typeof REVENUE_MODELS)[number];
export const DEFAULT_REVENUE_MODEL: RevenueModel = 'subscription';

// هل هذه القيمة نموذج إيراد صحيح (اشتراك / عمولة / الاثنان)؟
export function isRevenueModel(v: unknown): v is RevenueModel {
  return (
    typeof v === 'string' && (REVENUE_MODELS as readonly string[]).includes(v)
  );
}

/** True when subscription dues accrue under this model. */
// هل تستحق رسوم الاشتراك الشهري في هذا النموذج؟ (نعم للاشتراك والاثنان، ولا للعمولة فقط)
export function subscriptionAccrues(model: string | null | undefined): boolean {
  // Subs-revenue adv 2026-12-22: a corrupt/legacy model value owed
  // NOTHING on either leg (commissionAccrues is false for it too),
  // while every other door treats non-'commission' as the
  // subscription default (scheduler skip, cash-paid gate,
  // `?? 'subscription'`). Only the explicit commission-only model
  // stops subscription accrual.
  return model !== 'commission';
}

/** True when commission accrues under this model. */
// هل تستحق العمولة في هذا النموذج؟ (نعم للعمولة والاثنان، ولا للاشتراك فقط)
export function commissionAccrues(model: string | null | undefined): boolean {
  return model === 'commission' || model === 'both';
}

/** R65 — the effective commission % for one vendor under his model:
 *  a subscription-only vendor never accrues commission (0), whatever
 *  % is stored; otherwise the existing R35 rule — the owner's
 *  explicit per-vendor % wins (any value incl. 0%), a vendor with no
 *  explicit rate falls back to the global %. A stored % > 0 also
 *  counts as explicit (the seed/column default is 0, so a nonzero
 *  rate could only have come from an explicit owner terms-set). */
// النسبة الفعلية للعمولة لتاجر ما: الاشتراك فقط = صفر دائمًا؛ وإلا نسبة المالك الصريحة، أو النسبة العامة إن لم تُحدد.
export function effectiveCommissionPercentForModel(
  model: string | null | undefined,
  storedPercent: number | null | undefined,
  commissionExplicit: boolean | null | undefined,
  globalPct: number,
): number {
  if (!commissionAccrues(model)) return 0;
  if (commissionExplicit || Number(storedPercent) > 0)
    return Number(storedPercent) || 0;
  return globalPct;
}

/** True when the section sells products online (commission can accrue). */
// هل هذا القسم يبيع منتجات أونلاين (فيمكن أن تستحق عليه عمولة)؟
export function isOrderCategorySlug(slug?: string | null): boolean {
  return !!slug && (ORDER_CATEGORY_SLUGS as readonly string[]).includes(slug);
}

/** أقسام بلا دفع عميل داخل التطبيق (أحمد 2026-12-09 — 3 تعديلات +
 *  تعديل الصيانة + تقسيم السيارات): العقارات (إعلان + تواصل + طلب
 *  معاينة مجاني)، الوظائف (تقديم + CV + رقم تواصل)، الحكومية
 *  (دليل إرشادي — والكود كان يحظر البيع فيها أصلًا)، المبوبة
 *  (إعلان + تواصل)، الأخبار (قراءة فقط)، السيارات بيعًا (مستعملة
 *  وجديدة) وصيانةً (ورش — إعلان + تواصل مباشرة — «حتى الصيانة
 *  زيها برده»). **استثناء واحد داخل السيارات: التأجير مدفوع**
 *  (حجز بسياسة دفع التاجر، اشتراك وعمولة) — فبوابات الدفع لازم
 *  تفرّق بنوع نشاط السيارات (isNoPaymentCarsVendor) مش بالقسم
 *  بس. صيانة المنازل (home-services) مش في القايمة دي — حجزها
 *  مدفوع مقصود. إيراد المنصة من تاجر القسم ده اشتراكه/عمولته
 *  حسب تحديد المالك عند الموافقة — مفيش رسم نشر لكل إعلان
 *  (أحمد 2026-12-09). */
// أقسام بلا دفع داخل التطبيق — العميل يتواصل مع صاحب النشاط مباشرة.
export const NO_PAYMENT_CATEGORY_SLUGS = [
  'real-estate',
  'jobs',
  'government',
  'classifieds',
  'news',
  'cars',
] as const;

/** True when the section takes no customer payment inside the app. */
// هل القسم بلا دفع داخل التطبيق؟
export function isNoPaymentCategorySlug(slug?: string | null): boolean {
  return (
    !!slug && (NO_PAYMENT_CATEGORY_SLUGS as readonly string[]).includes(slug)
  );
}

/** D-16-01 (audit-decisions-6، أحمد — قرار محسوم): نشر المنتجات
 *  محظور في قسمي الحكومي والأخبار فقط — مش في كل أقسام بلا دفع.
 *  الحارس ده أضيق عمدًا من isNoPaymentCategorySlug: العقارات
 *  والوظائف والمبوبة والسيارات (بيع/صيانة) بلا دفع داخل التطبيق
 *  لكن نشر المنتجات فيها مسموح — العقارات بالذات لازم تفضل
 *  مسموحة (three-changes T5 بيتعمد 201 لإنشاء منتج عقاري).
 *  الحكومي والأخبار دليل/قراءة بس، فمفيش منتجات تُنشر فيهم أصلًا. */
// نشر المنتجات محظور في الحكومي والأخبار بس — مش كل أقسام بلا دفع.
export const NO_PRODUCT_PUBLISH_CATEGORY_SLUGS = [
  'government',
  'news',
] as const;

/** True when products may NOT be published in this section (government / news only). */
// هل نشر المنتجات محظور في هذا القسم؟ (حكومي/أخبار بس)
export function isNoProductPublishCategorySlug(slug?: string | null): boolean {
  return (
    !!slug &&
    (NO_PRODUCT_PUBLISH_CATEGORY_SLUGS as readonly string[]).includes(slug)
  );
}

/** قسم السيارات — الأنواع الفرعية الأربعة (أحمد 2026-12-09):
 *  مستعملة للبيع / جديدة للبيع / تأجير / ورش صيانة. التاجر صف
 *  واحد لكل نشاط، فالنوع على صف التاجر نفسه (Vendor.carsKind).
 *  null = قديم/غير محدد = يُعامل معاملة المستعملة (تواصل بس). */
// أنواع أنشطة السيارات الأربعة — القيم المخزنة في Vendor.carsKind.
export const CARS_KINDS = ['used', 'new', 'rental', 'workshop'] as const;
export type CarsKind = (typeof CARS_KINDS)[number];

/** True when this is a valid cars-subtype value. */
export function isCarsKind(v: unknown): v is CarsKind {
  return typeof v === 'string' && (CARS_KINDS as readonly string[]).includes(v);
}

/** True when the vendor is a car-rental activity — the ONLY paid
 *  kind inside the cars section (bookings under the vendor's payment
 *  policy, subscription + commission). Every other cars kind
 *  (used / new / workshop / null legacy) is contact-only. */
export function isRentalCarsKind(kind?: string | null): boolean {
  return kind === 'rental';
}

/** True when this vendor takes NO customer payment inside the app
 *  even though his section is cars: used / new / workshop / legacy.
 *  A rental cars vendor DOES take payment (bookings). */
export function isNoPaymentCarsVendor(
  vendor: { carsKind?: string | null } | null | undefined,
): boolean {
  return !isRentalCarsKind(vendor?.carsKind);
}

/** True when commission can accrue on this vendor's activity:
 *  online product sections (orders) + car rental (bookings collect
 *  money under the vendor's payment policy). On every other section
 *  the owner may still CHOOSE any model / % (Ahmed 2026-12-09) —
 *  it just accrues 0 there, since no in-app collection exists.
 *  Used by applyCommissionDefault (the server-side default %). */
export function commissionCanAccrueForSection(
  slug?: string | null,
  carsKind?: string | null,
): boolean {
  return (
    isOrderCategorySlug(slug) || (slug === 'cars' && isRentalCarsKind(carsKind))
  );
}

/** Parse a stored global_commission_rate AppConfig value ({ percent });
 *  anything missing or out of range falls back to the 10% default. */
// اقرأ النسبة العامة المخزنة (0–100)؛ أي قيمة ناقصة أو خارج النطاق تعود للافتراضي 10%.
export function parseGlobalCommissionRate(value: unknown): number {
  const percent =
    value && typeof value === 'object'
      ? (value as { percent?: unknown }).percent
      : undefined;
  // Subs-revenue adv 2026-12-22: strict shape, same as the admin
  // headline reader — Number(null)/Number('') is 0 and Number(true)
  // is 1, so a corrupt stored row silently zeroed (or 1%-ed) the
  // commission of every non-explicit vendor while the panel still
  // displayed the 10% default. Only a real stored number counts;
  // an explicit stored 0 stays 0.
  return typeof percent === 'number' && Number.isFinite(percent)
    ? Math.min(100, Math.max(0, percent))
    : DEFAULT_GLOBAL_COMMISSION_RATE;
}

/** R1-D203/D301 — بوابة استحقاق العمولة على المعاملة نفسها (العقد
 *  القائم): العمولة تستحق فقط على (1) طلبات أونلاين من أقسام
 *  البيع الستة، و(2) حجوزات تأجير السيارات (مورد نوعه 'rental').
 *  أي حجز آخر (طبيب/ملعب/قاعة/طاولة/درس/خروجات/خدمة منزلية أو
 *  غيرها — حجوزات الخدمة بلا مورد ليست تأجيرًا أبدًا) يستحق 0
 *  مهما كان نموذج التاجر أو نسبته المضبوطة: النسبة محفوظة كشرط
 *  مالك، لكنها لا تُنتج مالًا خارج العقد. البوابة تُطبَّق في
 *  اللقطة وقت الإنشاء وفي كل قراءة (تقارير/مستحقات/كشوف) حتى
 *  الحجوزات القديمة بلقطة خاطئة true لا تُطالب بعمولة لم تستحق
 *  أصلًا — بلا إعادة كتابة أي صف تاريخي أو كشف أو دفعة. */
/** True when a booking can accrue commission: car-rental only. */
export function bookingCommissionEligible(
  resourceType?: string | null,
): boolean {
  return resourceType === 'rental';
}

/** لقطة عمولة معاملة واحدة: النسبة الفعالة + هل تستحق، بعد بوابة
 *  الاستحقاق. معاملة غير مستحقة → { rate: 0, accrues: false }
 *  حتى لا تظهر نسبة مضللة على سطر لا عمولة عليه. */
export function commissionSnapshotFor(args: {
  eligible: boolean;
  model: string | null | undefined;
  storedPercent: number | null | undefined;
  commissionExplicit: boolean | null | undefined;
  globalPct: number;
  /** فترة تجربة سارية وقت المعاملة: «من غير رسوم على أيام
   *  التجربة» — اللقطة صفر حتى لو النموذج فيه عمولة. */
  trialActive?: boolean;
}): { rate: number; accrues: boolean } {
  if (!args.eligible || args.trialActive || !commissionAccrues(args.model))
    return { rate: 0, accrues: false };
  return {
    rate: effectiveCommissionPercentForModel(
      args.model,
      args.storedPercent,
      args.commissionExplicit,
      args.globalPct,
    ),
    accrues: true,
  };
}

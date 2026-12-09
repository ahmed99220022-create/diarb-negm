/** R35 (Ordering D5 / settings C-D2 / sections 21) — the ONE place for
 *  the commission-rate rules, so the backend, the approval flow and the
 *  reports can never disagree about them.
 *
 *  The model (Ahmed 2026-11-26, fixed at 10%, adjustable any time,
 *  owner-only): commission accrues ONLY on online product orders, so
 *  only the six sections whose vendors sell products online can carry
 *  a % above 0 (the D-8 gate in setVendorTerms enforces this). The
 *  global rate is the server-side DEFAULT for a buy-online vendor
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
  'restaurants', 'fashion', 'mobiles', 'pharmacies', 'supermarkets', 'shops',
] as const;

export const DEFAULT_GLOBAL_COMMISSION_RATE = 10;

export const GLOBAL_COMMISSION_RATE_KEY = 'global_commission_rate';

/** R65 — per-vendor revenue model (Ahmed 2026-12-06: subscription
 *  AND commission both exist; the OWNER chooses per vendor). One
 *  model per vendor row:
 *  - 'subscription' — subscription dues accrue, commission NEVER
 *    accrues (effective % = 0 in reports and in owed);
 *  - 'commission' — NO subscription row / dues / reminders /
 *    suspension; commission accrues on buy-online orders only;
 *  - 'both' — both accrue.
 *  Booking sections (non-order categories) MUST be 'subscription'
 *  (the terms endpoints 400 anything else, commission % forced 0).
 *  Default 'subscription' = today's behaviour for every existing
 *  vendor (added by synchronize, no SQL migration). */
export const REVENUE_MODELS = ['subscription', 'commission', 'both'] as const;
export type RevenueModel = (typeof REVENUE_MODELS)[number];
export const DEFAULT_REVENUE_MODEL: RevenueModel = 'subscription';

// هل هذه القيمة نموذج إيراد صحيح (اشتراك / عمولة / الاثنان)؟
export function isRevenueModel(v: unknown): v is RevenueModel {
  return typeof v === 'string' && (REVENUE_MODELS as readonly string[]).includes(v);
}

/** True when subscription dues accrue under this model. */
// هل تستحق رسوم الاشتراك الشهري في هذا النموذج؟ (نعم للاشتراك والاثنان، ولا للعمولة فقط)
export function subscriptionAccrues(model: RevenueModel | string | null | undefined): boolean {
  return model === 'subscription' || model === 'both' || model == null;
}

/** True when commission accrues under this model. */
// هل تستحق العمولة في هذا النموذج؟ (نعم للعمولة والاثنان، ولا للاشتراك فقط)
export function commissionAccrues(model: RevenueModel | string | null | undefined): boolean {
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
  model: RevenueModel | string | null | undefined,
  storedPercent: number | null | undefined,
  commissionExplicit: boolean | null | undefined,
  globalPct: number,
): number {
  if (!commissionAccrues(model)) return 0;
  if (commissionExplicit || Number(storedPercent) > 0) return Number(storedPercent) || 0;
  return globalPct;
}

/** True when the section sells products online (commission can accrue). */
// هل هذا القسم يبيع منتجات أونلاين (فيمكن أن تستحق عليه عمولة)؟
export function isOrderCategorySlug(slug?: string | null): boolean {
  return !!slug && (ORDER_CATEGORY_SLUGS as readonly string[]).includes(slug);
}

/** أقسام بلا دفع عميل داخل التطبيق (أحمد 2026-12-09 — 3 تعديلات +
 *  تعديل الصيانة): العقارات (إعلان + تواصل + طلب معاينة مجاني)،
 *  الوظائف (تقديم + CV + رقم تواصل)، الحكومية (دليل إرشادي —
 *  والكود كان يحظر البيع فيها أصلًا)، المبوبة (إعلان + تواصل)،
 *  الأخبار (قراءة فقط)، السيارات بيعًا وصيانةً (إعلان + تواصل
 *  مباشرة — «حتى الصيانة زيها برده»). صيانة المنازل
 *  (home-services) مش في القايمة دي — حجزها مدفوع مقصود.
 *  إيراد المنصة من تاجر القسم ده اشتراكه/عمولته حسب تحديد المالك
 *  عند الموافقة — مفيش رسم نشر لكل إعلان (أحمد 2026-12-09). */
// أقسام بلا دفع داخل التطبيق — العميل يتواصل مع صاحب النشاط مباشرة.
export const NO_PAYMENT_CATEGORY_SLUGS = [
  'real-estate', 'jobs', 'government', 'classifieds', 'news', 'cars',
] as const;

/** True when the section takes no customer payment inside the app. */
// هل القسم بلا دفع داخل التطبيق؟
export function isNoPaymentCategorySlug(slug?: string | null): boolean {
  return !!slug && (NO_PAYMENT_CATEGORY_SLUGS as readonly string[]).includes(slug);
}

/** Parse a stored global_commission_rate AppConfig value ({ percent });
 *  anything missing or out of range falls back to the 10% default. */
// اقرأ النسبة العامة المخزنة (0–100)؛ أي قيمة ناقصة أو خارج النطاق تعود للافتراضي 10%.
export function parseGlobalCommissionRate(value: unknown): number {
  const p = Number((value as any)?.percent);
  return Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : DEFAULT_GLOBAL_COMMISSION_RATE;
}

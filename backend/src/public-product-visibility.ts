// بوابة الرؤية العامة الواحدة للمنتج والنشاط (search/favorites/
// banners P1، 2026-12-22): قبلها كانت البوابة مكررة جزئيًا —
// listProducts/getProduct يفحصان التجميد والتفعيل، بينما
// comparePrices/searchDrugs والمفضلة (pin/listMine) و
// listVendorProducts يسرّبون منتج نشاط مجمّد أو غير مفعّل أو في
// قسم حكومي/أخبار أو قسم منتج معطّل. هنا تعريف واحد بصيغتين:
// JS للصفوف المحمّلة وSQL للاستعلامات (قبل LIMIT دائمًا)،
// والمستدعي وحده يقرر استثناء المالك/الأدمن/الفريق المخوّل.
import { isCategoryActive } from './category-gates';
import type { CategoryGateRow } from './category-gates';
import { isNoProductPublishCategorySlug } from './commission';
import { isActivityFrozen } from './commission-freeze';
import { activationPowersOn, normalizePendingTerms } from './vendor-activation';

export interface PublicVendorGateRow {
  status?: string | null;
  categoryId?: string | null;
  activityFrozen?: boolean | null;
  activationState?: string | null;
  trialEndsAt?: string | Date | null;
  pendingTerms?: unknown;
}

export interface PublicProductGateRow {
  categoryId?: string | null;
}

function categoryPublishesProducts(
  cat: CategoryGateRow | null | undefined,
): boolean {
  return isCategoryActive(cat) && !isNoProductPublishCategorySlug(cat?.slug);
}

/** نشاط ظاهر للعامة كنشاط (هدف مفضلة/دليل): قسم نشط (الحكومي
 *  والأخبار دليل مشروع هنا)، غير مجمّد، وتفعيله شغال. المعلّق
 *  يُسمح به فقط حيث يطلبه المستدعي صراحة (pin-before-approval
 *  الموثق في F32) وبلا فحص تفعيل — صاحب النشاط يجهّز قبل
 *  الاعتماد، لكن التجميد يوقفه حتى وهو معلّق. */
export function publicVendorVisible(
  vendor: PublicVendorGateRow | null | undefined,
  vendorCategory: CategoryGateRow | null | undefined,
  today: string,
  opts?: { allowPending?: boolean },
): boolean {
  if (!vendor) return false;
  if (isActivityFrozen(vendor)) return false;
  if (!isCategoryActive(vendorCategory)) return false;
  if (vendor.status === 'pending') return !!opts?.allowPending;
  if (vendor.status !== 'approved') return false;
  return activationPowersOn(
    vendor.activationState,
    vendor.trialEndsAt ? String(vendor.trialEndsAt).slice(0, 10) : null,
    today,
    vendor.status,
    normalizePendingTerms(vendor.pendingTerms),
  );
}

/** منتج ظاهر للعامة: نشاط معتمد في قسم نشاط نشط غير حكومي/
 *  أخبار، قسم المنتج نفسه نشط وغير حكومي/أخبار (صف قديم بلا
 *  قسم منتج يحكمه قسم النشاط؛ قسم منتج حاضر ومفقود الصف أو
 *  معطّل يفشل مغلقًا)، غير مجمّد، وactivationPowersOn كاملة
 *  بما فيها وقف رسوم fee_change المستحقة. */
export function publicProductVisible(
  product: PublicProductGateRow | null | undefined,
  vendor: PublicVendorGateRow | null | undefined,
  vendorCategory: CategoryGateRow | null | undefined,
  productCategory: CategoryGateRow | null | undefined,
  today: string,
): boolean {
  if (!product || !vendor) return false;
  if (vendor.status !== 'approved') return false;
  if (!categoryPublishesProducts(vendorCategory)) return false;
  if (
    product.categoryId &&
    product.categoryId !== vendor.categoryId &&
    !categoryPublishesProducts(productCategory)
  )
    return false;
  if (isActivityFrozen(vendor)) return false;
  return activationPowersOn(
    vendor.activationState,
    vendor.trialEndsAt ? String(vendor.trialEndsAt).slice(0, 10) : null,
    today,
    vendor.status,
    normalizePendingTerms(vendor.pendingTerms),
  );
}

/** مرآة SQL لنفس البوابة (alias المنتج p والنشاط v افتراضيًا).
 *  activationPowersOn كاملة: حالة/تجربة + وقف fee_change
 *  المستحق غير المكتمل وغير الصفري عند حالة active (التجربة
 *  المنتهية تسقط بفحص التجربة، والجارية لا يوقفها رسم مستحق —
 *  نفس dueActivationTransition). أرقام pendingTerms تُقرأ
 *  بحارس regex حتى لا يحوّل صف تالف الاستعلام إلى 500. */
export function publicProductVisibilitySql(
  productAlias = 'p',
  vendorAlias = 'v',
): string {
  const p = productAlias;
  const v = vendorAlias;
  const num = (key: string) =>
    `(CASE WHEN ${v}."pendingTerms"->>'${key}' ~ '^-?[0-9]+(\\.[0-9]+)?$' ` +
    `THEN (${v}."pendingTerms"->>'${key}')::numeric ELSE 0 END)`;
  const feeChangePause =
    `NOT (${v}."activationState" = 'active' ` +
    `AND ${v}."pendingTerms"->>'kind' = 'fee_change' ` +
    `AND ${v}."pendingTerms"->>'effectiveDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' ` +
    `AND left(${v}."pendingTerms"->>'effectiveDate', 10) <= CURRENT_DATE::text ` +
    `AND (${num('amountMonthly')} > 0 OR ${num('commissionPercent')} > 0) ` +
    `AND NOT (${v}."pendingTerms"->>'agreedAt' IS NOT NULL ` +
    `AND (${num('amountMonthly')} <= 0 ` +
    `OR ${v}."pendingTerms"->>'paidConfirmedAt' IS NOT NULL)))`;
  return (
    `${v}.status = 'approved' ` +
    `AND COALESCE(${v}."activityFrozen", false) = false ` +
    `AND (${v}."activationState" IS NULL OR ${v}."activationState" = 'active' ` +
    `OR (${v}."activationState" = 'trial' AND ${v}."trialEndsAt" IS NOT NULL ` +
    `AND ${v}."trialEndsAt" >= CURRENT_DATE)) ` +
    `AND ${feeChangePause} ` +
    `AND EXISTS (SELECT 1 FROM categories c ` +
    `WHERE c.id::text = ${v}."categoryId"::text ` +
    `AND c."isActive" IS NOT FALSE ` +
    `AND c.slug NOT IN ('government', 'news')) ` +
    `AND (${p}."categoryId" IS NULL OR ${p}."categoryId" = '' ` +
    `OR ${p}."categoryId"::text = ${v}."categoryId"::text ` +
    `OR EXISTS (SELECT 1 FROM categories pc ` +
    `WHERE pc.id::text = ${p}."categoryId"::text ` +
    `AND pc."isActive" IS NOT FALSE ` +
    `AND pc.slug NOT IN ('government', 'news')))`
  );
}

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
  const pt = `${v}."pendingTerms"`;
  // VGATE PG proof (2026-12-22): the business day is Cairo on both
  // sides — JS callers pass cairoDayStr, so SQL must not use the
  // session CURRENT_DATE (UTC on the hosted DB hid/showed rows for
  // ~2h after Cairo midnight, and any session TZ could flip it).
  const cairoToday = `(now() AT TIME ZONE 'Africa/Cairo')::date`;
  // JS Number(raw ?? 0) || 0 semantics for corrupt jsonb amounts:
  // number as-is, boolean 1/0, string parsed like JS (trim, sign,
  // exponent, .5, hex, Infinity; garbage/empty = 0), single-element
  // array unwraps, object/multi-element = NaN = 0. The old regex
  // read '1e2'/' 100 '/true/[100] as 0, so SQL showed fee-paused
  // vendors that getProduct/favorites hid.
  const parseText = (t: string) =>
    `(CASE WHEN btrim(${t}) = '' THEN 0 ` +
    `WHEN btrim(${t}) IN ('Infinity', '+Infinity') THEN '1e100'::numeric ` +
    `WHEN btrim(${t}) = '-Infinity' THEN '-1e100'::numeric ` +
    `WHEN btrim(${t}) ~ '^[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?$' ` +
    `THEN btrim(${t})::numeric ` +
    `WHEN btrim(${t}) ~ '^0[xX][0-9a-fA-F]{1,8}$' ` +
    `THEN (('x' || lpad(substr(btrim(${t}), 3), 8, '0'))::bit(32)::bigint)::numeric ` +
    `ELSE 0 END)`;
  const scalarNum = (j: string) =>
    `(CASE jsonb_typeof(${j}) ` +
    `WHEN 'number' THEN (${j} #>> '{}')::numeric ` +
    `WHEN 'boolean' THEN CASE WHEN (${j} #>> '{}') = 'true' THEN 1 ELSE 0 END ` +
    `WHEN 'string' THEN ${parseText(`(${j} #>> '{}')`)} ` +
    `ELSE 0 END)`;
  const num = (key: string) =>
    `(CASE WHEN jsonb_typeof(${pt}->'${key}') = 'array' ` +
    `AND jsonb_array_length(${pt}->'${key}') = 1 ` +
    `THEN ${scalarNum(`${pt}->'${key}'->0`)} ` +
    `ELSE ${scalarNum(`${pt}->'${key}'`)} END)`;
  // normalizePendingTerms scalarDateText: string/number/boolean
  // become text (0 -> '0', false -> 'false', both truthy), empty
  // string/object/array/missing become absent. The old IS NOT NULL
  // read agreedAt:'' and agreedAt:{} as agreed+paid (completed).
  const scalarPresent = (key: string) =>
    `(jsonb_typeof(${pt}->'${key}') IN ('string', 'number', 'boolean') ` +
    `AND (${pt}->>'${key}') <> '')`;
  const effectiveDue =
    `(${scalarPresent('effectiveDate')} ` +
    `AND left(${pt}->>'effectiveDate', 10) <= ${cairoToday}::text)`;
  const feeChangePause =
    `NOT (${v}."activationState" = 'active' ` +
    `AND ${pt}->>'kind' = 'fee_change' ` +
    `AND ${effectiveDue} ` +
    `AND (${num('amountMonthly')} > 0 OR ${num('commissionPercent')} > 0) ` +
    `AND NOT (${scalarPresent('agreedAt')} ` +
    `AND (${num('amountMonthly')} <= 0 ` +
    `OR ${scalarPresent('paidConfirmedAt')})))`;
  return (
    `${v}.status = 'approved' ` +
    `AND COALESCE(${v}."activityFrozen", false) = false ` +
    `AND (${v}."activationState" IS NULL OR ${v}."activationState" = 'active' ` +
    `OR (${v}."activationState" = 'trial' AND ${v}."trialEndsAt" IS NOT NULL ` +
    `AND ${v}."trialEndsAt" >= ${cairoToday})) ` +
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

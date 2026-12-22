// ترقيم صفحات القوائم + DTO نحيف (perf-pagination-dto، 2026-12-12):
// قوائم الكتالوج (أنشطة/منتجات/موارد/إعلانات/أخبار) كانت ترجع الجدول
// كله في كل إقلاع/تحديث، وصور base64 الثقيلة (روشتة/إثبات/سيرة ذاتية)
// كانت تسافر مع كل صف في كل قائمة. هنا قواعد نقية بلا Nest/DB:
//   - parsePagination: ?limit=&offset= (أو ?page=) بسقف صارم،
//     وافتراضي 100 صف — شكل الرد يبقى مصفوفة كما هو (توافق الواجهة
//     الحالية)، والواجهة تجلب الصفحات تباعًا عند الحاجة للكل.
//   - slimHeavyFields: أي قيمة data: URL ثقيلة تخرج من رد القائمة
//     وتُستبدل بـ null + علم hasX، وتُجلب وحدها بطلب مفرد مصادق عند
//     الفتح. الروابط https القصيرة (تخزين خارجي) تبقى كما هي —
//     رخيصة ولا تحتاج طلبًا إضافيًا.
//   - صورة المنتج الافتراضية (SVG مضمّنة ~1.3KB في كل صف) تخرج من
//     القائمة: imageUrl=null + imageIsDefault=true، والواجهة تبني
//     الافتراضي محليًا (defaultProductImg موجودة أصلًا).

import { clampOffset } from './input-limits';

export interface PageParams {
  take: number;
  skip: number;
}

export const CATALOG_DEFAULT_LIMIT = 100;
export const CATALOG_MAX_LIMIT = 500;

/** تحليل ?limit/?offset/?page: قيم فاسدة/ضخمة تُقصّ ولا تُرفض —
 *  القائمة العامة لا يجب أن تنكسر برقم مكتوب غلط في الرابط. */
/** Dynamic-API audit P2-8 (2026-12-21): an explicitly supplied
 *  limit/offset/page that is not a plain non-negative integer (or a
 *  zero limit/page) is a client error, not a silent default — the
 *  caller asked for a page shape the API cannot honour and must not
 *  quietly receive the whole first page instead. Absent values keep
 *  the defaults; an over-max limit is still capped (existing
 *  contract), never an error. Returns an Arabic message or null. */
export function paginationQueryError(raw?: {
  limit?: unknown;
  offset?: unknown;
  page?: unknown;
}): string | null {
  const check = (v: unknown, min: number): boolean => {
    if (v === undefined || v === null || v === '') return true;
    if (typeof v !== 'string' && typeof v !== 'number') return false;
    const s = String(v).trim();
    return /^\d+$/.test(s) && Number(s) >= min;
  };
  if (!check(raw?.limit, 1) || !check(raw?.offset, 0) || !check(raw?.page, 1))
    return 'معاملات الترقيم غير صحيحة — limit وpage أرقام صحيحة من 1، وoffset من 0';
  return null;
}

export function parsePagination(
  raw?: { limit?: unknown; offset?: unknown; page?: unknown },
  defaultLimit = CATALOG_DEFAULT_LIMIT,
  maxLimit = CATALOG_MAX_LIMIT,
): PageParams {
  // Semantic-stage4 P2-S4-6b: the 500 ceiling is enforced HERE,
  // not only by call-site discipline — a future caller passing
  // maxLimit=5000 (or a default above the ceiling) is clamped,
  // so the capacity pin is behavioural, not textual.
  maxLimit = Math.min(
    Number.isFinite(maxLimit) && maxLimit > 0 ? maxLimit : CATALOG_MAX_LIMIT,
    CATALOG_MAX_LIMIT,
  );
  defaultLimit = Math.min(
    Number.isFinite(defaultLimit) && defaultLimit > 0
      ? defaultLimit
      : CATALOG_DEFAULT_LIMIT,
    maxLimit,
  );
  const n =
    typeof raw?.limit === 'string'
      ? parseInt(raw.limit, 10)
      : Number(raw?.limit);
  const take =
    Number.isFinite(n) && n > 0
      ? Math.min(Math.max(Math.floor(n), 1), maxLimit)
      : defaultLimit;
  let skip = clampOffset(raw?.offset);
  if (raw?.offset === undefined && raw?.page !== undefined) {
    const p =
      typeof raw.page === 'string' ? parseInt(raw.page, 10) : Number(raw.page);
    if (Number.isFinite(p) && p > 1)
      skip = clampOffset((Math.floor(p) - 1) * take);
  }
  return { take, skip };
}

/** قصّ مصفوفة مُرشّحة/مُرتّبة في الذاكرة لصفحة واحدة. */
export function paginateArray<T>(rows: T[], page: PageParams): T[] {
  return rows.slice(page.skip, page.skip + page.take);
}

/** قيمة ثقيلة مضمّنة (data: URL) — لا مكان لها في رد قائمة. */
export function isHeavyDataUrl(v: unknown): boolean {
  return typeof v === 'string' && v.startsWith('data:') && v.length > 512;
}

/**
 * إخراج الحقول الثقيلة من صف قائمة: كل حقل في الخريطة
 * (اسم الحقل ← اسم علم الوجود) إن كان data: URL ثقيلًا يصبح null
 * والعلم true؛ الرابط https يبقى والعلم يعكس وجوده أصلًا.
 */
export function slimHeavyFields<T extends Record<string, unknown>>(
  row: T,
  fields: Record<string, string>,
): T & Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const [field, flag] of Object.entries(fields)) {
    const v = out[field];
    out[flag] = out[flag] === true || (typeof v === 'string' && v.length > 0);
    // Depths P2-2: mapped fields are PRIVATE images (receipt/proof/
    // rx). An https URL is just as openable as a data URL, so it
    // must not ride the list/single read either — flag only, the
    // image itself comes from the guarded private-image endpoint.
    if (typeof v === 'string' && v.length > 0) out[field] = null;
  }
  return out as T & Record<string, unknown>;
}

/** علامة صورة المنتج الافتراضية الداخلية (product-contract.ts). */
const DEFAULT_PRODUCT_IMAGE_MARKER = 'diarb-negm-default-product';

/**
 * DTO منتج نحيف للقوائم: الصورة الافتراضية المضمّنة تخرج
 * (imageUrl=null + imageIsDefault=true) والواجهة ترسم افتراضيها
 * المحلي؛ صورة صاحبها (رابط https) تبقى كما هي.
 */
export function slimProductForList<T extends { imageUrl?: string | null }>(
  row: T,
): T & { imageIsDefault: boolean; hasImage: boolean } {
  const img = row.imageUrl;
  const isDefault =
    typeof img === 'string' &&
    img.startsWith('data:image/svg+xml') &&
    img.includes(DEFAULT_PRODUCT_IMAGE_MARKER);
  if (isDefault) {
    return { ...row, imageUrl: null, imageIsDefault: true, hasImage: false };
  }
  if (isHeavyDataUrl(img)) {
    // Depths P2-4: a heavy REAL owner photo is not the default —
    // say so (hasImage) instead of claiming imageIsDefault.
    return { ...row, imageUrl: null, imageIsDefault: false, hasImage: true };
  }
  return {
    ...row,
    imageIsDefault: false,
    hasImage: typeof img === 'string' && img.length > 0,
  };
}

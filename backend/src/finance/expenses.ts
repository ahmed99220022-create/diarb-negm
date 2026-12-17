// مصروفات الشركة (Ahmed 2026-12-08 20:34).
// الدوال النقية هنا فقط — بلا Nest وبلا قاعدة بيانات — حتى يغطيها
// الـ unit spec دون تشغيل أي شيء (نفس نمط finance-buckets.ts).
import { monthKey, monthBoundsOf } from '../calendar';
import { round2 } from './finance-buckets';

/** الفئات الخمس الجاهزة — تُزرع عند أول استخدام (لا حذف تلقائي). */
export const DEFAULT_EXPENSE_CATEGORIES: readonly string[] = [
  'رواتب الموظفين',
  'عمولات',
  'إيجارات',
  'لوازم للشركة',
  'استضافات',
];

/** اسم الصف الذي تجمع فيه المصروفات بلا فئة (تكاليف قديمة). */
export const UNCATEGORIZED_EXPENSE_NAME = 'غير مصنّف';

/** نطاق الشهر الحالي (تقويم القاهرة) — الافتراضي لتقرير المصروفات. */
export function currentMonthRange(now: Date = new Date()): {
  from: string;
  to: string;
} {
  const b = monthBoundsOf(monthKey(now));
  return { from: b.first, to: b.last };
}

/** حلّ نطاق التقرير: من–إلى إن أُعطيا، وإلا الشهر الحالي كاملًا. */
export function expenseReportRange(
  from?: string,
  to?: string,
): { from: string; to: string } {
  if (from && to) return { from, to };
  const cur = currentMonthRange();
  return { from: from ?? cur.from, to: to ?? cur.to };
}

export interface ExpenseRowLike {
  /** معرّف الفئة — null = بلا فئة. */
  categoryId?: string | null;
  /** اسم الفئة — null/فارغ = غير مصنّف. */
  categoryName: string | null | undefined;
  amount: number;
}

export interface ExpenseCategoryTotal {
  categoryId: string | null;
  categoryName: string;
  count: number;
  total: number;
}

export interface ExpenseTotals {
  byCategory: ExpenseCategoryTotal[];
  total: number;
  count: number;
}

// تجميع المصروفات حسب الفئة: إجمالي كل فئة + الإجمالي العام.
// الترتيب: الأكبر أولًا (ثم الاسم للثبات)؛ صف «غير مصنّف» للصفوف بلا فئة.
// المفتاح هو الاسم (فريد في قاعدة البيانات بقيد unique).
export function groupExpensesByCategory(rows: ExpenseRowLike[]): ExpenseTotals {
  const map = new Map<
    string,
    { categoryId: string | null; count: number; total: number }
  >();
  for (const r of rows) {
    const name = (r.categoryName || '').trim() || UNCATEGORIZED_EXPENSE_NAME;
    const cur = map.get(name) ?? {
      categoryId:
        name === UNCATEGORIZED_EXPENSE_NAME ? null : (r.categoryId ?? null),
      count: 0,
      total: 0,
    };
    cur.count += 1;
    cur.total = round2(cur.total + Number(r.amount || 0));
    map.set(name, cur);
  }
  const byCategory = [...map.entries()]
    .map(([categoryName, v]) => ({
      categoryId: v.categoryId,
      categoryName,
      count: v.count,
      total: v.total,
    }))
    .sort(
      (a, b) =>
        b.total - a.total || a.categoryName.localeCompare(b.categoryName, 'ar'),
    );
  return {
    byCategory,
    total: round2(byCategory.reduce((s, c) => s + c.total, 0)),
    count: byCategory.reduce((s, c) => s + c.count, 0),
  };
}

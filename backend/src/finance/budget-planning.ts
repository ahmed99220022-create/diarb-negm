// الميزانية التخطيطية (منسق ميزانية الشركة — شريحة 6، Ahmed 2026-12-08).
// الدوال النقية هنا فقط — بلا Nest وبلا قاعدة بيانات — حتى يغطيها
// الـ unit spec دون تشغيل أي شيء (نفس نمط expenses.ts).
// القاعدة: المخطط يُخزَّن (كيان Budget: فئة + شهر + مبلغ)، والفعلي
// يُحسب وقت التقرير من المصروفات الفعلية في نفس الشهر — فلا يمكن
// أن يختلف الفعلي المعروض عن المصروفات المسجلة فعلًا.
import { monthKey, monthBoundsOf, shiftMonthKey } from '../calendar';
import { round2 } from './finance-buckets';
import { UNCATEGORIZED_EXPENSE_NAME } from './expenses';

/** شهر تقويمي YYYY-MM صالح؟ (السنة أي 4 أرقام، والشهر 01–12). */
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export function isValidMonth(m: unknown): m is string {
  return typeof m === 'string' && MONTH_RE.test(m);
}

/** الشهر الحالي (تقويم القاهرة) — الافتراضي لتقرير المقارنة. */
export function currentBudgetMonth(now: Date = new Date()): string {
  return monthKey(now);
}

/** الشهر السابق لمفتاح شهر YYYY-MM (لزر «نسخ ميزانية الشهر السابق»). */
export function prevMonthKey(yyyyMm: string): string {
  return shiftMonthKey(yyyyMm, -1);
}

/** نطاق أيام الشهر (من–إلى) لجلب المصروفات الفعلية فيه. */
export function monthRangeOf(yyyyMm: string): { from: string; to: string } {
  const b = monthBoundsOf(yyyyMm);
  return { from: b.first, to: b.last };
}

export interface BudgetRowLike {
  /** معرّف الفئة — null = مصروفات بلا فئة («غير مصنّف»). */
  categoryId: string | null;
  categoryName: string | null | undefined;
  planned: number;
  actual: number;
}

export interface BudgetComparisonRow {
  categoryId: string | null;
  categoryName: string;
  planned: number;
  actual: number;
  /** المتبقي = المخطط − الفعلي (سالب حين تتجاوز الفئة ميزانيتها). */
  remaining: number;
  /** نسبة الاستهلاك (فعلي/مخطط × 100) — null حين لا ميزانية أصلًا
   *  (لا مقام يُقسم عليه)؛ 0 حين المخطط والفعلي صفر. */
  usedPercent: number | null;
  /** تجاوزت الفئة ميزانيتها (الفعلي > المخطط — ومنها المخطط صفر). */
  overBudget: boolean;
}

export interface BudgetComparisonTotals {
  planned: number;
  actual: number;
  remaining: number;
  usedPercent: number | null;
  overBudgetCount: number;
  categoriesCount: number;
}

// صف مقارنة واحد: المخطط والفعلي والمتبقي ونسبة الاستهلاك والتجاوز.
// التقريب قروش في كل خطوة حتى لا تتسرب كسور عشرية للواجهة.
export function budgetComparisonRow(r: BudgetRowLike): BudgetComparisonRow {
  const planned = round2(Number(r.planned || 0));
  const actual = round2(Number(r.actual || 0));
  const remaining = round2(planned - actual);
  return {
    categoryId: r.categoryId ?? null,
    categoryName: (r.categoryName || '').trim() || UNCATEGORIZED_EXPENSE_NAME,
    planned,
    actual,
    remaining,
    usedPercent:
      planned > 0 ? round2((actual / planned) * 100) : actual > 0 ? null : 0,
    overBudget: actual > planned,
  };
}

// المقارنة الكاملة: صف لكل فئة + الإجمالي العام.
// الترتيب: الفعلي الأكبر أولًا (ثم الاسم للثبات).
export function budgetComparison(rows: BudgetRowLike[]): {
  rows: BudgetComparisonRow[];
  totals: BudgetComparisonTotals;
} {
  const out = rows
    .map(budgetComparisonRow)
    .sort(
      (a, b) =>
        b.actual - a.actual ||
        a.categoryName.localeCompare(b.categoryName, 'ar'),
    );
  const planned = round2(out.reduce((s, r) => s + r.planned, 0));
  const actual = round2(out.reduce((s, r) => s + r.actual, 0));
  return {
    rows: out,
    totals: {
      planned,
      actual,
      remaining: round2(planned - actual),
      usedPercent:
        planned > 0 ? round2((actual / planned) * 100) : actual > 0 ? null : 0,
      overBudgetCount: out.filter((r) => r.overBudget).length,
      categoriesCount: out.length,
    },
  };
}

export interface PlannedLike {
  categoryId: string;
  categoryName?: string | null;
  amount: number;
}

export interface ActualLike {
  categoryId: string | null;
  categoryName: string | null | undefined;
  amount: number;
}

// دمج الميزانية المخططة مع الفعلي: كل فئة لها ميزانية أو مصروف
// فعلي (أو الاثنان) تظهر صفًا واحدًا؛ فئة بلا ميزانية ولا مصروف
// لا تظهر. المصروف بلا فئة يجمع في صف «غير مصنّف» بمخطط صفر —
// حتى يطابق إجمالي الفعلي مصروفات الشهر الحقيقية (كما في تقرير
// المصروفات) ولا يختفي منه جنيه.
export function mergeBudgetRows(
  budgets: PlannedLike[],
  actuals: ActualLike[],
): BudgetRowLike[] {
  const map = new Map<string, BudgetRowLike>();
  for (const b of budgets) {
    map.set(b.categoryId, {
      categoryId: b.categoryId,
      categoryName: b.categoryName ?? null,
      planned: round2(Number(b.amount || 0)),
      actual: 0,
    });
  }
  for (const a of actuals) {
    const key = a.categoryId ?? '__uncategorized__';
    const cur = map.get(key);
    if (cur) {
      cur.actual = round2(cur.actual + Number(a.amount || 0));
    } else {
      map.set(key, {
        categoryId: a.categoryId ?? null,
        categoryName: a.categoryName ?? null,
        planned: 0,
        actual: round2(Number(a.amount || 0)),
      });
    }
  }
  return [...map.values()];
}

// مصروفات متكررة وتذكيرات (شريحة الميزانية 7/8) — وحدة الرياضيات النقية.
import {
  isValidMonth,
  monthOf,
  daysInMonth,
  dueDateForMonth,
  dayDiff,
  classifyReminder,
  buildReminders,
  planGeneration,
  generatedCostLabel,
  REMINDER_WINDOW_DAYS,
} from './recurring-expenses';

const RENT = {
  id: 'r1',
  categoryId: 'c-rent',
  categoryName: 'إيجارات',
  label: 'إيجار المقر',
  amount: 2000,
  dayOfMonth: 1,
  isActive: true,
};
const SALARIES = {
  id: 'r2',
  categoryId: 'c-sal',
  categoryName: 'رواتب الموظفين',
  label: 'رواتب الموظفين',
  amount: 5000,
  dayOfMonth: 30,
  isActive: true,
};

describe('recurring-expenses (pure)', () => {
  it('الشهر الصالح YYYY-MM فقط', () => {
    expect(isValidMonth('2026-12')).toBe(true);
    expect(isValidMonth('2026-13')).toBe(false);
    expect(isValidMonth('2026-1')).toBe(false);
    expect(isValidMonth('2026-12-01')).toBe(false);
    expect(isValidMonth('')).toBe(false);
  });

  it('يوم الاستحقاق يُقصّ إلى آخر الشهر (31 في فبراير → 28)', () => {
    expect(daysInMonth('2026-02')).toBe(28);
    expect(daysInMonth('2026-12')).toBe(31);
    expect(dueDateForMonth('2026-02', 31)).toBe('2026-02-28');
    expect(dueDateForMonth('2026-12', 30)).toBe('2026-12-30');
    expect(dueDateForMonth('2026-12', 1)).toBe('2026-12-01');
    expect(monthOf('2026-12-08')).toBe('2026-12');
    expect(dayDiff('2026-12-08', '2026-12-30')).toBe(22);
    expect(dayDiff('2026-12-08', '2026-12-01')).toBe(-7);
  });

  it('المتأخر: يومه فات في الشهر الحالي ولم تُولَّد', () => {
    // اليوم 8 ديسمبر — الإيجار يوم 1 فات ولم يُولَّد.
    const item = classifyReminder(RENT, '2026-12-08', false);
    expect(item).not.toBeNull();
    expect(item!.status).toBe('overdue');
    expect(item!.dueDate).toBe('2026-12-01');
    expect(item!.daysLeft).toBe(-7);
  });

  it('قرب الموعد: خلال 7 أيام (شامل اليوم) — واليوم نفسه 0', () => {
    // الرواتب يوم 30: في 8 ديسمبر بعيدة (22 يومًا) → لا تذكير.
    expect(classifyReminder(SALARIES, '2026-12-08', false)).toBeNull();
    // في 25 ديسمبر: 5 أيام → قرب موعدها.
    const soon = classifyReminder(SALARIES, '2026-12-25', false);
    expect(soon).not.toBeNull();
    expect(soon!.status).toBe('due-soon');
    expect(soon!.dueDate).toBe('2026-12-30');
    expect(soon!.daysLeft).toBe(5);
    // يوم الاستحقاق نفسه: قرب موعدها بـ 0.
    const today = classifyReminder(SALARIES, '2026-12-30', false);
    expect(today).not.toBeNull();
    expect(today!.status).toBe('due-soon');
    expect(today!.daysLeft).toBe(0);
    // بعد 7 أيام بالضبط تدخل؛ 8 أيام لا.
    expect(classifyReminder(SALARIES, '2026-12-23', false)!.daysLeft).toBe(7);
    expect(classifyReminder(SALARIES, '2026-12-22', false)).toBeNull();
  });

  it('المولَّدة هذا الشهر لا تظهر متأخرة؛ واستحقاق الشهر التالي القريب يظهر', () => {
    // الإيجار يوم 1 وُلّد في ديسمبر — في 8 ديسمبر لا تذكير (1 يناير بعيد).
    expect(classifyReminder(RENT, '2026-12-08', true)).toBeNull();
    // في 27 ديسمبر: استحقاق يناير (1 يناير) بعد 5 أيام → قرب موعدها.
    const next = classifyReminder(RENT, '2026-12-27', true);
    expect(next).not.toBeNull();
    expect(next!.status).toBe('due-soon');
    expect(next!.dueDate).toBe('2027-01-01');
    expect(next!.daysLeft).toBe(5);
  });

  it('المتوقفة لا تذكير لها أبدًا', () => {
    const off = { ...RENT, isActive: false };
    expect(classifyReminder(off, '2026-12-08', false)).toBeNull();
    expect(classifyReminder(off, '2026-12-01', false)).toBeNull();
  });

  it('قائمة المستحقات: المتأخر أولًا ثم قرب الموعد، مرتبة بالاستحقاق', () => {
    const items = buildReminders(
      [
        SALARIES,
        RENT,
        { ...RENT, id: 'r3', label: 'إيجار المخزن', dayOfMonth: 5 },
      ],
      '2026-12-08',
      new Set(),
    );
    // الإيجار يوم 1 متأخر، إيجار المخزن يوم 5 متأخر، الرواتب بعيدة.
    expect(items.map((i) => i.ruleId)).toEqual(['r1', 'r3']);
    expect(items.every((i) => i.status === 'overdue')).toBe(true);
    expect(items[0].dueDate).toBe('2026-12-01');
  });

  it('خطة التوليد: الشهر الحالي يولّد الحالّ فقط؛ الماضي يولّد الكل', () => {
    // 8 ديسمبر: الإيجار (يوم 1) يُولَّد، الرواتب (يوم 30) لم يحلّ يومها.
    const plan = planGeneration(
      [RENT, SALARIES],
      '2026-12',
      '2026-12-08',
      new Set(),
    );
    expect(plan.map((p) => p.action)).toEqual(['generate', 'not_due_yet']);
    expect(plan[0].dueDate).toBe('2026-12-01');
    expect(plan[1].dueDate).toBe('2026-12-30');
    // الشهر الماضي (نوفمبر): الكل حلّ — يُولَّد الكل.
    const past = planGeneration(
      [RENT, SALARIES],
      '2026-11',
      '2026-12-08',
      new Set(),
    );
    expect(past.map((p) => p.action)).toEqual(['generate', 'generate']);
    expect(past[1].dueDate).toBe('2026-11-30');
    // المولَّدة لا تتكرر؛ المتوقفة لا توليد لها.
    const again = planGeneration(
      [RENT, SALARIES, { ...RENT, id: 'r9', isActive: false }],
      '2026-12',
      '2026-12-08',
      new Set(['r1']),
    );
    expect(again.map((p) => p.action)).toEqual([
      'already_generated',
      'not_due_yet',
      'inactive',
    ]);
  });

  it('بيان المصروف المولَّد يحمل شهر التوليد', () => {
    expect(generatedCostLabel('إيجار المقر', '2026-12')).toBe(
      'إيجار المقر — 2026-12',
    );
    expect(REMINDER_WINDOW_DAYS).toBe(7);
  });
});

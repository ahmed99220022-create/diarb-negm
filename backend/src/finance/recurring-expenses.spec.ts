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

  it('حدود التاريخ: يوم 1، حد 7/8 أيام، قصّ فبراير، آخر يوم في الشهر', () => {
    // يوم 1 نفسه: قاعدة يوم 1 غير المولَّدة قرب موعدها بـ 0 —
    // ليست متأخرة (المتأخر يبدأ من يوم 2). كسر هذا الافتراض
    // اختبار الـ e2e كل أول شهر.
    const first = classifyReminder(RENT, '2026-12-01', false);
    expect(first!.status).toBe('due-soon');
    expect(first!.dueDate).toBe('2026-12-01');
    expect(first!.daysLeft).toBe(0);
    const second = classifyReminder(RENT, '2026-12-02', false);
    expect(second!.status).toBe('overdue');
    expect(second!.daysLeft).toBe(-1);
    // المولَّدة هذا الشهر (يوم 1): حد النافذة بالضبط — 24 ديسمبر
    // استحقاق 1 يناير بعد 8 أيام فلا تذكير، و25 ديسمبر بعد 7
    // فيظهر due-soon. افتراض «المولَّدة لا تظهر أبدًا» كسر الـ
    // e2e في آخر 7 أيام من كل شهر.
    expect(classifyReminder(RENT, '2026-12-24', true)).toBeNull();
    const edge = classifyReminder(RENT, '2026-12-25', true);
    expect(edge!.status).toBe('due-soon');
    expect(edge!.dueDate).toBe('2027-01-01');
    expect(edge!.daysLeft).toBe(7);
    const lastDay = classifyReminder(RENT, '2026-12-31', true);
    expect(lastDay!.status).toBe('due-soon');
    expect(lastDay!.daysLeft).toBe(1);
    // «البعيد» المقصوص لآخر الشهر: يوم 31 في 21 ديسمبر بعد 10
    // أيام فلا يظهر، وفي 24 ديسمبر بعد 7 فيظهر. (القصّ القديم
    // عند 28 في الـ e2e جعله يظهر من يوم 21 — فشل CI 2026-12-21.)
    const far = { ...SALARIES, dayOfMonth: 31 };
    expect(classifyReminder(far, '2026-12-21', false)).toBeNull();
    expect(classifyReminder(far, '2026-12-24', false)!.daysLeft).toBe(7);
    // قصّ فبراير: قاعدة يوم 31 تستحق 28 فبراير؛ في 21 فبراير
    // بعد 7 أيام due-soon، وفي 28 فبراير بـ 0، وفي 1 مارس
    // استحقاقها التالي 31 مارس بعيد فلا تذكير (التأخر يُحسب
    // داخل شهر الاستحقاق نفسه فقط).
    expect(classifyReminder(far, '2026-02-21', false)!.dueDate).toBe(
      '2026-02-28',
    );
    expect(classifyReminder(far, '2026-02-21', false)!.daysLeft).toBe(7);
    expect(classifyReminder(far, '2026-02-28', false)!.daysLeft).toBe(0);
    expect(classifyReminder(far, '2026-03-01', false)).toBeNull();
    // خطة التوليد في آخر يوم: كل قاعدة حلّ يومها (المقصوصة
    // أيضًا) فتُولَّد؛ وقبل آخر يوم بيوم تبقى قاعدة آخر يوم
    // not_due_yet.
    const planLast = planGeneration(
      [RENT, far],
      '2026-02',
      '2026-02-28',
      new Set(),
    );
    expect(planLast.map((p) => p.action)).toEqual(['generate', 'generate']);
    expect(planLast[1].dueDate).toBe('2026-02-28');
    const planBefore = planGeneration(
      [RENT, far],
      '2026-02',
      '2026-02-27',
      new Set(),
    );
    expect(planBefore.map((p) => p.action)).toEqual([
      'generate',
      'not_due_yet',
    ]);
  });

  it('بيان المصروف المولَّد يحمل شهر التوليد', () => {
    expect(generatedCostLabel('إيجار المقر', '2026-12')).toBe(
      'إيجار المقر — 2026-12',
    );
    expect(REMINDER_WINDOW_DAYS).toBe(7);
  });
});

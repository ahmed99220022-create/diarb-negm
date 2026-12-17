// إشعارات التذكيرات المتكررة (متابعة شريحة الميزانية 7/8) — وحدة
// الدوال النقية: المستلمون + العناوين والنصوص + شهر الاستحقاق.
import {
  recurringReminderRecipients,
  recurringReminderTitleAr,
  recurringReminderBodyAr,
  recurringReminderDueMonth,
} from './recurring-reminder-notifications';
import type { ReminderItem } from './recurring-expenses';

const OWNER = 'owner-1';
const CREATOR = 'creator-1';

function item(over: Partial<ReminderItem> = {}): ReminderItem {
  return {
    ruleId: 'r1',
    categoryId: 'c-rent',
    categoryName: 'إيجارات',
    label: 'إيجار المقر',
    amount: 2000,
    dueDate: '2026-12-01',
    status: 'overdue',
    daysLeft: -7,
    createdById: CREATOR,
    ...over,
  };
}

describe('recurring-reminder-notifications (pure)', () => {
  it('المستلمون: منشئ القاعدة + المالك — والمنشئ المالك لا يتكرر', () => {
    expect(recurringReminderRecipients(item(), [OWNER])).toEqual([
      OWNER,
      CREATOR,
    ]);
    // المنشئ هو المالك نفسه → مرة واحدة بس.
    expect(
      recurringReminderRecipients(item({ createdById: OWNER }), [OWNER]),
    ).toEqual([OWNER]);
    // قاعدة قديمة بلا منشئ → المالك وحده.
    expect(
      recurringReminderRecipients(item({ createdById: null }), [OWNER]),
    ).toEqual([OWNER]);
    // مالكان اثنان + المنشئ — كلهم مرة واحدة.
    expect(recurringReminderRecipients(item(), [OWNER, 'owner-2'])).toEqual([
      OWNER,
      'owner-2',
      CREATOR,
    ]);
  });

  it('شهر الاستحقاق من تاريخه — يميز استحقاقات الشهور المتتالية', () => {
    expect(recurringReminderDueMonth(item())).toBe('2026-12');
    expect(recurringReminderDueMonth(item({ dueDate: '2027-01-01' }))).toBe(
      '2027-01',
    );
  });

  it('العنوان: متأخر وقرب موعد — بالفئة والبيان', () => {
    expect(recurringReminderTitleAr('overdue', item())).toBe(
      'مصروف متكرر متأخر: إيجارات — إيجار المقر',
    );
    expect(recurringReminderTitleAr('due-soon', item())).toBe(
      'مصروف متكرر قرب موعده: إيجارات — إيجار المقر',
    );
    // بلا اسم فئة → البيان وحده.
    expect(
      recurringReminderTitleAr('overdue', item({ categoryName: null })),
    ).toBe('مصروف متكرر متأخر: إيجار المقر');
  });

  it('النص: المتأخر يذكر أيام التأخير والمبلغ والتاريخ', () => {
    const body = recurringReminderBodyAr('overdue', item());
    expect(body).toContain('متأخر 7 يوم');
    expect(body).toContain('1 ديسمبر 2026');
    expect(body).toContain('2000');
    expect(body).toContain('لم يُولَّد بعد');
  });

  it('النص: قرب الموعد — «يستحق اليوم» حين daysLeft = 0، و«بعد N يوم» غيره', () => {
    const today = item({
      status: 'due-soon',
      dueDate: '2026-12-30',
      daysLeft: 0,
    });
    expect(recurringReminderBodyAr('due-soon', today)).toContain(
      'يستحق اليوم 30 ديسمبر 2026',
    );
    const soon = item({
      status: 'due-soon',
      dueDate: '2026-12-30',
      daysLeft: 5,
    });
    expect(recurringReminderBodyAr('due-soon', soon)).toContain(
      'يستحق بعد 5 يوم (30 ديسمبر 2026)',
    );
    expect(recurringReminderBodyAr('due-soon', soon)).toContain('2000');
  });

  it('الراتب/الإيجار القادم: نفس قاعدة المستلمين — المالك + المنشئ، لا ثالث', () => {
    // قاعدة رواتب أنشأها موظف إدارة: مستلماها المالك والمنشئ فقط.
    const sal = item({
      categoryId: 'c-sal',
      categoryName: 'رواتب الموظفين',
      label: 'رواتب الموظفين',
      amount: 5000,
      dueDate: '2026-12-30',
      status: 'due-soon',
      daysLeft: 3,
    });
    expect(recurringReminderRecipients(sal, [OWNER])).toEqual([OWNER, CREATOR]);
    expect(recurringReminderTitleAr('due-soon', sal)).toBe(
      'مصروف متكرر قرب موعده: رواتب الموظفين — رواتب الموظفين',
    );
  });
});

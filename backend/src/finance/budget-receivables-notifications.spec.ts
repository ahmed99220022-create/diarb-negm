// إشعارات المستحقات — اختبار الدوال النقية (بلا قاعدة بيانات):
// مستوى التنبيه (متأخر/قادم/بلا تنبيه) + طرفا كل نوع + العناوين والنصوص.
import {
  receivableNotifyLevel,
  receivableNotifyParties,
  receivableAlertTitleAr,
  receivableAlertBodyAr,
  addDays,
  RECEIVABLE_DUE_SOON_DAYS,
} from './budget-receivables-notifications';
import type { ReceivableItem } from './budget-receivables';

function item(over: Partial<ReceivableItem>): ReceivableItem {
  return {
    id: 'x',
    kind: 'refund',
    side: 'due_from_us',
    amount: 120,
    dueDate: '2026-12-08',
    status: 'due',
    debtorName: 'مطعم الشيف',
    debtorId: 'v1',
    creditorName: 'عميل',
    creditorId: 'c1',
    ref: 'RF-1',
    label: 'مسترد RF-1',
    details: {},
    ...over,
  };
}

describe('receivableNotifyLevel', () => {
  it('المتأخر يُنبَّه متأخرًا مهما كان تاريخه', () => {
    expect(
      receivableNotifyLevel(
        item({ status: 'overdue', dueDate: '2026-11-01' }),
        '2026-12-08',
      ),
    ).toBe('overdue');
  });
  it('due_soon الصريحة (راتب/إيجار) تُنبَّه قادمًا', () => {
    expect(
      receivableNotifyLevel(
        item({ status: 'due_soon', dueDate: '2026-12-20' }),
        '2026-12-08',
      ),
    ).toBe('due_soon');
  });
  it('مستحق بتاريخ خلال 7 أيام يُنبَّه قادمًا (قسط بعد 3 أيام)', () => {
    expect(
      receivableNotifyLevel(
        item({ status: 'due', dueDate: '2026-12-11' }),
        '2026-12-08',
      ),
    ).toBe('due_soon');
  });
  it('مستحق بتاريخ اليوم نفسه يُنبَّه قادمًا (نقدية COD مسلَّمة اليوم)', () => {
    expect(
      receivableNotifyLevel(
        item({ status: 'due', dueDate: '2026-12-08' }),
        '2026-12-08',
      ),
    ).toBe('due_soon');
  });
  it('مستحق بتاريخ مضى قريبًا يُنبَّه قادمًا لا متأخرًا (مسترد حديث / اشتراك الشهر الحالي)', () => {
    expect(
      receivableNotifyLevel(
        item({ status: 'due', dueDate: '2026-12-01' }),
        '2026-12-08',
      ),
    ).toBe('due_soon');
  });
  it('مستحق بتاريخ بعد 7 أيام لا يُنبَّه بعد (قسط بعد 30 يومًا)', () => {
    expect(
      receivableNotifyLevel(
        item({ status: 'due', dueDate: '2026-12-16' }),
        '2026-12-08',
      ),
    ).toBeNull();
  });
  it('مستحق بلا تاريخ لا يُنبَّه (لا موعد يُقاس عليه)', () => {
    expect(
      receivableNotifyLevel(
        item({ status: 'due', dueDate: null }),
        '2026-12-08',
      ),
    ).toBeNull();
  });
  it('حد النافذة 7 أيام شامل: اليوم + 7 يُنبَّه، واليوم + 8 لا', () => {
    expect(RECEIVABLE_DUE_SOON_DAYS).toBe(7);
    expect(
      receivableNotifyLevel(
        item({ status: 'due', dueDate: '2026-12-15' }),
        '2026-12-08',
      ),
    ).toBe('due_soon');
    expect(
      receivableNotifyLevel(
        item({ status: 'due', dueDate: '2026-12-16' }),
        '2026-12-08',
      ),
    ).toBeNull();
  });
  it('addDays تعبر نهاية الشهر', () => {
    expect(addDays('2026-12-28', 7)).toBe('2027-01-04');
  });
});

describe('receivableNotifyParties', () => {
  it('اشتراك: التاجر مدين والمنصة دائنة', () => {
    const p = receivableNotifyParties(
      item({ kind: 'subscription', debtorId: 'v1', creditorId: null }),
    );
    expect(p.debtor).toEqual({ domain: 'vendor', id: 'v1' });
    expect(p.creditor).toEqual({ domain: 'platform', id: null });
  });
  it('قسط: العميل مدين والتاجر دائن', () => {
    const p = receivableNotifyParties(
      item({ kind: 'installment', debtorId: 'c1', creditorId: 'v2' }),
    );
    expect(p.debtor).toEqual({ domain: 'customer', id: 'c1' });
    expect(p.creditor).toEqual({ domain: 'vendor', id: 'v2' });
  });
  it('نقدية COD: المندوب مدين والتاجر دائن', () => {
    const p = receivableNotifyParties(
      item({ kind: 'delivery_company', debtorId: 'cr1', creditorId: 'v1' }),
    );
    expect(p.debtor).toEqual({ domain: 'courier', id: 'cr1' });
    expect(p.creditor).toEqual({ domain: 'vendor', id: 'v1' });
  });
  it('مسترد: التاجر مدين والعميل دائن', () => {
    const p = receivableNotifyParties(
      item({ kind: 'refund', debtorId: 'v1', creditorId: 'c1' }),
    );
    expect(p.debtor).toEqual({ domain: 'vendor', id: 'v1' });
    expect(p.creditor).toEqual({ domain: 'customer', id: 'c1' });
  });
  it('عمولة موظف: المنصة مدينة والموظف دائن', () => {
    const p = receivableNotifyParties(
      item({ kind: 'employee_commission', debtorId: null, creditorId: 'e1' }),
    );
    expect(p.debtor).toEqual({ domain: 'platform', id: null });
    expect(p.creditor).toEqual({ domain: 'employee', id: 'e1' });
  });
  it('راتب/إيجار: المنصة طرفان — بلا طرف خارجي', () => {
    const p = receivableNotifyParties(
      item({ kind: 'salary_rent', debtorId: null, creditorId: null }),
    );
    expect(p.debtor.domain).toBe('platform');
    expect(p.creditor.domain).toBe('platform');
  });
  it('تسوية: المنصة مدينة والتاجر دائن', () => {
    const p = receivableNotifyParties(
      item({ kind: 'settlement', debtorId: null, creditorId: 'v1' }),
    );
    expect(p.debtor).toEqual({ domain: 'platform', id: null });
    expect(p.creditor).toEqual({ domain: 'vendor', id: 'v1' });
  });
});

describe('receivableAlertTitleAr / receivableAlertBodyAr', () => {
  it('عنوان ونص المتأخر يذكران المبلغ والتاريخ والطرفين', () => {
    const it = item({
      kind: 'subscription',
      status: 'overdue',
      dueDate: '2026-11-01',
      amount: 500,
      label: 'اشتراك أساسية — شهر 2026-11',
    });
    expect(receivableAlertTitleAr('overdue', it)).toContain('مستحق متأخر');
    const body = receivableAlertBodyAr('overdue', it);
    expect(body).toContain('500 جنيه');
    expect(body).toContain('1 نوفمبر 2026');
    expect(body).toContain('مطعم الشيف');
  });
  it('عنوان ونص القادم يذكران اقتراب الموعد', () => {
    const it = item({
      kind: 'refund',
      status: 'due',
      dueDate: '2026-12-01',
      amount: 120,
    });
    expect(receivableAlertTitleAr('due_soon', it)).toContain('يقترب موعده');
    expect(receivableAlertBodyAr('due_soon', it)).toContain('120 جنيه');
  });
});

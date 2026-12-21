// مصفوفة تدفق اعتماد/تفعيل التاجر (أحمد 2026-12-10) — قرارات نقية.
import {
  initialActivationState,
  activationPowersOn,
  dueActivationTransition,
  stateAfterAgreement,
  termsDetailsAr,
  PendingTerms,
  feeEffectiveDateError,
  normalizePendingTerms,
} from './vendor-activation';

const pt = (over: Partial<PendingTerms>): PendingTerms => ({
  kind: 'initial',
  amountMonthly: 0,
  commissionPercent: 0,
  revenueModel: 'subscription',
  effectiveDate: null,
  agreedAt: null,
  paidConfirmedAt: null,
  ...over,
});

describe('مصفوفة الاعتماد 0/0، 0/>0، >0/0، >0/>0', () => {
  it('0/0 يتفعّل فورًا', () => {
    expect(
      initialActivationState({ amountMonthly: 0, commissionPercent: 0 }),
    ).toBe('active');
  });
  it('0/عمولة مستني موافقة', () => {
    expect(
      initialActivationState({ amountMonthly: 0, commissionPercent: 10 }),
    ).toBe('pending_agreement');
  });
  it('اشتراك/0 مستني موافقة ثم دفع', () => {
    expect(
      initialActivationState({ amountMonthly: 500, commissionPercent: 0 }),
    ).toBe('pending_agreement');
  });
  it('اشتراك+عمولة مستني موافقة ثم دفع', () => {
    expect(
      initialActivationState({ amountMonthly: 500, commissionPercent: 10 }),
    ).toBe('pending_agreement');
  });
});

describe('الصلاحيات قبل/بعد كل بوابة', () => {
  it('pending/paused مقفولة، active/trial شغالة', () => {
    expect(activationPowersOn('pending_agreement', null, '2026-12-10')).toBe(
      false,
    );
    expect(activationPowersOn('pending_payment', null, '2026-12-10')).toBe(
      false,
    );
    expect(activationPowersOn('paused_terms', null, '2026-12-10')).toBe(false);
    expect(activationPowersOn('active', null, '2026-12-10')).toBe(true);
    expect(activationPowersOn('trial', '2026-12-17', '2026-12-17')).toBe(true);
    expect(activationPowersOn('trial', '2026-12-17', '2026-12-18')).toBe(false);
    expect(activationPowersOn(null, null, '2026-12-10')).toBe(true);
  });
});

describe('اشتراكات إضافية P2-9/P2-1', () => {
  it('تجربة بلا تاريخ نهاية مش أبدية: صلاحيات مقفولة وانتقال وقف', () => {
    expect(activationPowersOn('trial', null, '2026-12-10')).toBe(false);
    expect(
      dueActivationTransition({
        state: 'trial',
        trialEndsAt: null,
        pendingTerms: pt({ kind: 'trial', amountMonthly: 500 }),
        today: '2026-12-10',
      }),
    ).toBe('trial_expired_paused');
  });
  it('رسوم حلّ تاريخها أثناء تجربة سارية لا توقفها في منتصفها', () => {
    expect(
      dueActivationTransition({
        state: 'trial',
        trialEndsAt: '2026-12-31',
        pendingTerms: pt({
          kind: 'fee_change',
          amountMonthly: 700,
          effectiveDate: '2026-12-20',
        }),
        today: '2026-12-21',
      }),
    ).toBeNull();
    expect(
      activationPowersOn(
        'trial',
        '2026-12-31',
        '2026-12-21',
        'approved',
        pt({
          kind: 'fee_change',
          amountMonthly: 700,
          effectiveDate: '2026-12-20',
        }),
      ),
    ).toBe(true);
  });
});

describe('بعد ضغطة موافق', () => {
  it('عمولة بس -> تفعيل', () => {
    expect(
      stateAfterAgreement({
        pendingTerms: pt({ commissionPercent: 10, agreedAt: 'x' }),
        today: '2026-12-10',
      }),
    ).toBe('active');
  });
  it('اشتراك >0 -> مستني دفع', () => {
    expect(
      stateAfterAgreement({
        pendingTerms: pt({ amountMonthly: 500, agreedAt: 'x' }),
        today: '2026-12-10',
      }),
    ).toBe('pending_payment');
  });
  it('رسوم مستقبلية وافق ولسه مدفعش -> شغال بالقديم لحد التاريخ', () => {
    expect(
      stateAfterAgreement({
        pendingTerms: pt({
          kind: 'fee_change',
          amountMonthly: 700,
          effectiveDate: '2027-01-01',
          agreedAt: 'x',
        }),
        today: '2026-12-10',
      }),
    ).toBe('active');
  });
});

describe('انتهاء التجربة وتاريخ تنفيذ الرسوم', () => {
  it('تجربة خلصت بلا إكمال -> وقف', () => {
    expect(
      dueActivationTransition({
        state: 'trial',
        trialEndsAt: '2026-12-17',
        pendingTerms: pt({ kind: 'trial', amountMonthly: 500 }),
        today: '2026-12-18',
      }),
    ).toBe('trial_expired_paused');
  });
  it('تجربة صفر/صفر خلصت -> تفعيل', () => {
    expect(
      dueActivationTransition({
        state: 'trial',
        trialEndsAt: '2026-12-17',
        pendingTerms: pt({ kind: 'trial' }),
        today: '2026-12-18',
      }),
    ).toBe('trial_expired_active');
  });
  it('تجربة وافق ودفع أثناءها -> تفعيل مش وقف', () => {
    expect(
      dueActivationTransition({
        state: 'trial',
        trialEndsAt: '2026-12-17',
        pendingTerms: pt({
          kind: 'trial',
          amountMonthly: 500,
          agreedAt: 'x',
          paidConfirmedAt: 'y',
        }),
        today: '2026-12-18',
      }),
    ).toBe('trial_expired_active');
  });
  it('رسوم وصل تاريخها بلا إكمال -> وقف؛ مكتملة -> تطبيق', () => {
    const base = { state: 'active', trialEndsAt: null, today: '2027-01-01' };
    expect(
      dueActivationTransition({
        ...base,
        pendingTerms: pt({
          kind: 'fee_change',
          amountMonthly: 700,
          effectiveDate: '2027-01-01',
        }),
      }),
    ).toBe('fee_change_pause');
    expect(
      dueActivationTransition({
        ...base,
        pendingTerms: pt({
          kind: 'fee_change',
          amountMonthly: 700,
          effectiveDate: '2027-01-01',
          agreedAt: 'x',
          paidConfirmedAt: 'y',
        }),
      }),
    ).toBe('apply_fee_change');
    expect(
      dueActivationTransition({
        ...base,
        today: '2026-12-31',
        pendingTerms: pt({
          kind: 'fee_change',
          amountMonthly: 700,
          effectiveDate: '2027-01-01',
        }),
      }),
    ).toBeNull();
  });
});

describe('صمت الصفر في نص التفاصيل', () => {
  it('الصفر ما يظهرش كمبلغ مستحق', () => {
    expect(
      termsDetailsAr({ amountMonthly: 0, commissionPercent: 0 }),
    ).not.toContain('0 جنيه');
    expect(
      termsDetailsAr({ amountMonthly: 0, commissionPercent: 10 }),
    ).toContain('عمولة 10');
    expect(
      termsDetailsAr({ amountMonthly: 500, commissionPercent: 0 }),
    ).not.toContain('عمولة');
  });
});

describe('R1-D304 تاريخ تنفيذ الرسوم', () => {
  it('الماضي مرفوض عربيًا', () => {
    expect(feeEffectiveDateError('2020-01-01', '2026-12-10')).toContain(
      'الماضي',
    );
    expect(feeEffectiveDateError('2026-12-09', '2026-12-10')).toContain(
      'الماضي',
    );
  });
  it('النهاردة والمستقبل صالحان', () => {
    expect(feeEffectiveDateError('2026-12-10', '2026-12-10')).toBeNull();
    expect(feeEffectiveDateError('2027-01-01', '2026-12-10')).toBeNull();
  });
  it('الفاسد/غير الحقيقي مرفوض', () => {
    expect(feeEffectiveDateError('', '2026-12-10')).toBeTruthy();
    expect(feeEffectiveDateError('2026-02-31', '2026-01-01')).toContain(
      'مش تاريخ حقيقي',
    );
  });
});

describe('R4-D420 تغيير رسوم إلى 0/0 يسري مباشرة', () => {
  const zeroChange = (over: Partial<PendingTerms> = {}) =>
    pt({
      kind: 'fee_change',
      amountMonthly: 0,
      commissionPercent: 0,
      effectiveDate: '2027-01-01',
      agreedAt: null,
      paidConfirmedAt: null,
      ...over,
    });
  it('تاريخه وصل بلا موافقة: تطبيق مباشر لا وقف (شغال/واقف/معلّق)', () => {
    for (const state of [
      'active',
      'trial',
      'paused_terms',
      'pending_agreement',
      'pending_payment',
    ]) {
      expect(
        dueActivationTransition({
          state,
          trialEndsAt: null,
          pendingTerms: zeroChange(),
          today: '2027-01-01',
        }),
      ).toBe('apply_fee_change');
      expect(
        dueActivationTransition({
          state,
          trialEndsAt: null,
          pendingTerms: zeroChange(),
          today: '2027-02-15',
        }),
      ).toBe('apply_fee_change');
    }
  });
  it('قبل تاريخه: لا انتقال (القديم سارٍ لحد السريان)', () => {
    expect(
      dueActivationTransition({
        state: 'active',
        trialEndsAt: null,
        pendingTerms: zeroChange(),
        today: '2026-12-31',
      }),
    ).toBeNull();
  });
  it('مكوّن واحد صفر والآخر >0: مسار الموافقة/الوقف كما كان', () => {
    expect(
      dueActivationTransition({
        state: 'active',
        trialEndsAt: null,
        today: '2027-01-01',
        pendingTerms: zeroChange({ commissionPercent: 10 }),
      }),
    ).toBe('fee_change_pause');
    expect(
      dueActivationTransition({
        state: 'active',
        trialEndsAt: null,
        today: '2027-01-01',
        pendingTerms: zeroChange({ amountMonthly: 300 }),
      }),
    ).toBe('fee_change_pause');
  });
  it('رفع من 0/0 لمكوّن >0 بلا موافقة: وقف (الموافقة تعود)', () => {
    expect(
      dueActivationTransition({
        state: 'active',
        trialEndsAt: null,
        today: '2027-01-01',
        pendingTerms: pt({
          kind: 'fee_change',
          amountMonthly: 0,
          commissionPercent: 5,
          effectiveDate: '2027-01-01',
        }),
      }),
    ).toBe('fee_change_pause');
  });
  it('انتهاء تجربة 0/0 سليم كما كان (ضابط لا يُمس)', () => {
    expect(
      dueActivationTransition({
        state: 'trial',
        trialEndsAt: '2026-12-17',
        pendingTerms: pt({ kind: 'trial' }),
        today: '2026-12-18',
      }),
    ).toBe('trial_expired_active');
  });
  it('علامة الإشعار الإعلامي الواحد تُحفظ في التطبيع', () => {
    const p = normalizePendingTerms({
      kind: 'fee_change',
      amountMonthly: 0,
      commissionPercent: 0,
      effectiveDate: '2027-01-01',
      zeroFeeNotifiedAt: '2026-12-11T00:00:00.000Z',
    });
    expect(p?.zeroFeeNotifiedAt).toBe('2026-12-11T00:00:00.000Z');
    expect(
      normalizePendingTerms({ kind: 'fee_change' })?.zeroFeeNotifiedAt,
    ).toBeNull();
  });
});

// R4-D501 — change-fees with both fields empty (frontend sent
// {effectiveDate} only) created pendingTerms with the SAME values
// and notified the vendor to agree/pay or be paused at the date,
// although the owner changed nothing. The no-op rejection is a
// pure decision (feeChangeNoopError) wired into changeVendorFees
// before any save/notify/audit, plus a frontend guard in
// w4ChangeFees. HTTP behaviour is pinned in
// test/r4fix-candidates.e2e-spec.ts.
import { readFileSync } from 'fs';
import { join } from 'path';
import { feeChangeNoopError, mergeFeeChangeTerms } from './vendor-activation';

const both = { baseSubscriptionAccrues: true, baseCommissionAccrues: true };

describe('R4-D501 change-fees بلا تغيير مرفوض بلا أثر', () => {
  it('لا مكوّن مرسل: المدمج = الأساس فيُرفض عربيًا', () => {
    const base = { amountMonthly: 500, commissionPercent: 10 };
    const merged = mergeFeeChangeTerms({
      base,
      dto: {},
      subscriptionAccrues: true,
      commissionAccrues: true,
    });
    expect(merged).toEqual(base);
    expect(feeChangeNoopError({ base, ...both, merged })).toContain(
      'مفيش تغيير في الرسوم',
    );
  });

  it('قيم مرسلة مطابقة للفعالة/المعلقة تُرفض (واحد أو الاتنين)', () => {
    const base = { amountMonthly: 500, commissionPercent: 10 };
    for (const dto of [
      { amountMonthly: 500 },
      { commissionPercent: 10 },
      { amountMonthly: 500, commissionPercent: 10 },
      { amountMonthly: null, commissionPercent: null },
    ]) {
      const merged = mergeFeeChangeTerms({
        base,
        dto,
        subscriptionAccrues: true,
        commissionAccrues: true,
      });
      expect(feeChangeNoopError({ base, ...both, merged })).toContain(
        'اكتب قيمة جديدة واحدة على الأقل',
      );
    }
  });

  it('0 صريح مطابق لصفر قائم لا-تغيير؛ و0 يصفّر غير الصفري تغيير حقيقي', () => {
    const zeroBase = { amountMonthly: 0, commissionPercent: 10 };
    expect(
      feeChangeNoopError({
        base: zeroBase,
        ...both,
        merged: mergeFeeChangeTerms({
          base: zeroBase,
          dto: { amountMonthly: 0 },
          subscriptionAccrues: true,
          commissionAccrues: true,
        }),
      }),
    ).toContain('مفيش تغيير');
    const base = { amountMonthly: 500, commissionPercent: 10 };
    expect(
      feeChangeNoopError({
        base,
        ...both,
        merged: mergeFeeChangeTerms({
          base,
          dto: { amountMonthly: 0 },
          subscriptionAccrues: true,
          commissionAccrues: true,
        }),
      }),
    ).toBeNull();
    expect(
      feeChangeNoopError({
        base,
        ...both,
        merged: mergeFeeChangeTerms({
          base,
          dto: { commissionPercent: 0 },
          subscriptionAccrues: true,
          commissionAccrues: true,
        }),
      }),
    ).toBeNull();
  });

  it('مكوّن واحد مختلف يمر كما كان (عقد R3-D202 محفوظ)', () => {
    const base = { amountMonthly: 400, commissionPercent: 10 };
    for (const dto of [{ commissionPercent: 20 }, { amountMonthly: 500 }]) {
      expect(
        feeChangeNoopError({
          base,
          ...both,
          merged: mergeFeeChangeTerms({
            base,
            dto,
            subscriptionAccrues: true,
            commissionAccrues: true,
          }),
        }),
      ).toBeNull();
    }
  });

  it('الأساس يُطبَّع بنموذجه: مبلغ باقة لنموذج عمولة-فقط ليس قيمة فعالة', () => {
    // Summary base may carry a plan amount although subscription
    // does not accrue; re-sending the same commission is a no-op,
    // not a "change" from 500 to 0.
    const base = { amountMonthly: 500, commissionPercent: 10 };
    const merged = mergeFeeChangeTerms({
      base,
      dto: { commissionPercent: 10 },
      subscriptionAccrues: false,
      commissionAccrues: true,
    });
    expect(merged).toEqual({ amountMonthly: 0, commissionPercent: 10 });
    expect(
      feeChangeNoopError({
        base,
        baseSubscriptionAccrues: false,
        baseCommissionAccrues: true,
        merged,
      }),
    ).toContain('مفيش تغيير');
    // A real commission change under commission-only still passes.
    expect(
      feeChangeNoopError({
        base,
        baseSubscriptionAccrues: false,
        baseCommissionAccrues: true,
        merged: { amountMonthly: 0, commissionPercent: 15 },
      }),
    ).toBeNull();
  });

  it('تبديل النموذج الذي يصفّر مكوّنًا مستحقًا تغيير حقيقي يمر', () => {
    const base = { amountMonthly: 500, commissionPercent: 10 };
    const merged = mergeFeeChangeTerms({
      base,
      dto: {},
      subscriptionAccrues: true,
      commissionAccrues: false,
    });
    expect(feeChangeNoopError({ base, ...both, merged })).toBeNull();
  });

  it('صيغ الفراغ كلها كالغياب: "" ومسافات لا تصفّر صامتًا (تأكيد فريق المال)', () => {
    const base = { amountMonthly: 400, commissionPercent: 10 };
    for (const dto of [
      { amountMonthly: '', commissionPercent: '' },
      { amountMonthly: '  ', commissionPercent: '' },
      { amountMonthly: '', commissionPercent: 10 },
      { amountMonthly: 400, commissionPercent: '' },
    ]) {
      const merged = mergeFeeChangeTerms({
        base,
        dto,
        subscriptionAccrues: true,
        commissionAccrues: true,
      });
      expect(merged).toEqual(base); // never 0/0 silent zeroing
      expect(feeChangeNoopError({ base, ...both, merged })).toContain(
        'مفيش تغيير في الرسوم',
      );
    }
    // One empty + one real change: empty keeps its base component.
    expect(
      mergeFeeChangeTerms({
        base,
        dto: { amountMonthly: '', commissionPercent: 20 },
        subscriptionAccrues: true,
        commissionAccrues: true,
      }),
    ).toEqual({ amountMonthly: 400, commissionPercent: 20 });
    // Corrupt types pass as NaN for the caller's Arabic rejection.
    expect(
      Number.isNaN(
        mergeFeeChangeTerms({
          base,
          dto: { amountMonthly: true as never },
          subscriptionAccrues: true,
          commissionAccrues: true,
        }).amountMonthly,
      ),
    ).toBe(true);
  });

  it('معلّقة بنموذج مختلف + تاريخ فقط بلا نموذج صريح = لا-تغيير (ملاحظة مراجعة)', () => {
    // Effective subscription-only, pending commission-only 0/10.
    // Date-only (no revenueModel) merges under the EFFECTIVE model
    // to 0/0, which differs from the pending base — it used to pass,
    // replace the pending terms, reset agreedAt and notify.
    const base = { amountMonthly: 0, commissionPercent: 10 };
    const merged = mergeFeeChangeTerms({
      base,
      dto: {},
      subscriptionAccrues: true,
      commissionAccrues: false,
    });
    expect(merged).toEqual({ amountMonthly: 0, commissionPercent: 0 });
    const pendingAccruals = {
      baseSubscriptionAccrues: false,
      baseCommissionAccrues: true,
    };
    expect(
      feeChangeNoopError({
        base,
        ...pendingAccruals,
        merged,
        explicit: { revenueModelSent: false },
      }),
    ).toContain('مفيش تغيير في الرسوم');
    // Empty shapes are still no explicit component.
    expect(
      feeChangeNoopError({
        base,
        ...pendingAccruals,
        merged,
        explicit: {
          amountMonthly: '',
          commissionPercent: null,
          revenueModelSent: false,
        },
      }),
    ).toContain('مفيش تغيير في الرسوم');
    // Re-sending the pending values themselves (no model) is a no-op.
    expect(
      feeChangeNoopError({
        base,
        ...pendingAccruals,
        merged: mergeFeeChangeTerms({
          base,
          dto: { amountMonthly: 0, commissionPercent: 10 },
          subscriptionAccrues: true,
          commissionAccrues: false,
        }),
        explicit: {
          amountMonthly: 0,
          commissionPercent: 10,
          revenueModelSent: false,
        },
      }),
    ).toContain('مفيش تغيير في الرسوم');
    // A genuinely different explicit component still passes, and an
    // explicit model switch still passes (existing contracts).
    expect(
      feeChangeNoopError({
        base,
        ...pendingAccruals,
        merged: { amountMonthly: 600, commissionPercent: 0 },
        explicit: { amountMonthly: 600, revenueModelSent: false },
      }),
    ).toBeNull();
    expect(
      feeChangeNoopError({
        base,
        ...pendingAccruals,
        merged,
        explicit: { revenueModelSent: true },
      }),
    ).toBeNull();
    // Wiring: changeVendorFees passes what was explicitly sent.
    const people = readFileSync(
      join(__dirname, 'people', 'people.module.ts'),
      'utf8',
    );
    // Whitespace-insensitive pin (prior formatting reflowed the site).
    expect(people.replace(/\s+/g, '')).toContain(
      'revenueModelSent:dto.revenueModel!==undefined',
    );
  });

  it('الواجهة تمنع الحقلين فاضيين قبل الإرسال', () => {
    const html = readFileSync(
      join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    const start = html.indexOf('function w4ChangeFees');
    expect(start).toBeGreaterThan(-1);
    const fn = html.slice(start, start + 3000);
    expect(fn).toContain(
      'body.amountMonthly === undefined && body.commissionPercent === undefined',
    );
    expect(fn).toContain('مفيش تغيير في الرسوم');
    // Guard runs before the POST.
    expect(fn.indexOf('مفيش تغيير في الرسوم')).toBeLessThan(
      fn.indexOf("apiPost('/subscriptions/vendor/'"),
    );
  });
});

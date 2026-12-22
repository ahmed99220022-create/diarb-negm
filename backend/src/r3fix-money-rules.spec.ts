// R3-F2 regression (round 3 money/business rules): D201 quantity cap,
// D202 change-fees partial component, D203 COD delivered refundable,
// D206 deposit capped at booking total, D401 past booking rejected,
// D133 suspended vendor powersOn=false. Pure decisions only — the
// HTTP/SQL/CSV behaviour is pinned in test/r3fix-money-rules.e2e-spec.ts.
import { activationPowersOn, mergeFeeChangeTerms } from './vendor-activation';
import {
  MAX_QUANTITY,
  quantityWithinLimit,
  quantityValidForUnit,
  orderTotalWithinLimit,
} from './product-quantity';
import { orderMoneyCollected } from './refund-rules';
import { cappedDepositAmount } from './entities';
import { bookingPastError, isRealDateStr } from './commerce/commerce.module';
import { orderMoney } from './finance/finance-buckets';

describe('R3-D202 change-fees بمكوّن واحد لا يصفّر الآخر', () => {
  const base = { amountMonthly: 400, commissionPercent: 10 };
  it('{commissionPercent:20} وحده يبقي الاشتراك 400', () => {
    expect(
      mergeFeeChangeTerms({
        base,
        dto: { commissionPercent: 20 },
        subscriptionAccrues: true,
        commissionAccrues: true,
      }),
    ).toEqual({ amountMonthly: 400, commissionPercent: 20 });
  });
  it('{amountMonthly:500} وحده يبقي العمولة 10', () => {
    expect(
      mergeFeeChangeTerms({
        base,
        dto: { amountMonthly: 500 },
        subscriptionAccrues: true,
        commissionAccrues: true,
      }),
    ).toEqual({ amountMonthly: 500, commissionPercent: 10 });
  });
  it('التصفير المقصود بإرسال 0 صراحة', () => {
    expect(
      mergeFeeChangeTerms({
        base,
        dto: { amountMonthly: 0, commissionPercent: 0 },
        subscriptionAccrues: true,
        commissionAccrues: true,
      }),
    ).toEqual({ amountMonthly: 0, commissionPercent: 0 });
    expect(
      mergeFeeChangeTerms({
        base,
        dto: { commissionPercent: 0 },
        subscriptionAccrues: true,
        commissionAccrues: true,
      }),
    ).toEqual({ amountMonthly: 400, commissionPercent: 0 });
  });
  it('تبديل النموذج يصفّر غير المستحق فقط', () => {
    expect(
      mergeFeeChangeTerms({
        base,
        dto: {},
        subscriptionAccrues: true,
        commissionAccrues: false,
      }),
    ).toEqual({ amountMonthly: 400, commissionPercent: 0 });
    expect(
      mergeFeeChangeTerms({
        base,
        dto: {},
        subscriptionAccrues: false,
        commissionAccrues: true,
      }),
    ).toEqual({ amountMonthly: 0, commissionPercent: 10 });
  });
});

describe('R3-D133 الموقوف صلاحياته مقفولة في كل سطح', () => {
  it('active + suspended = powersOn false', () => {
    expect(activationPowersOn('active', null, '2026-12-10', 'suspended')).toBe(
      false,
    );
    expect(
      activationPowersOn('trial', '2026-12-17', '2026-12-10', 'suspended'),
    ).toBe(false);
    // pending keeps the pre-approval catalog-preparation contract
    // (Python R21 D1); rejected is locked like suspended.
    expect(activationPowersOn('active', null, '2026-12-10', 'pending')).toBe(
      true,
    );
    expect(activationPowersOn('active', null, '2026-12-10', 'rejected')).toBe(
      false,
    );
    expect(activationPowersOn('active', null, '2026-12-10', 'approved')).toBe(
      true,
    );
    expect(activationPowersOn('active', null, '2026-12-10')).toBe(true);
  });
});

describe('R3-D201 حد الكمية الموحّد', () => {
  it('100000000 مرفوضة، والحد نفسه مقبول', () => {
    expect(MAX_QUANTITY).toBe(1000000);
    expect(quantityWithinLimit(100000000)).toBe(false);
    expect(quantityWithinLimit(1000000)).toBe(true);
    expect(quantityWithinLimit(10000)).toBe(true);
    expect(quantityWithinLimit(0)).toBe(false);
    // Food-extra F-14: fractional kilo/liter in 0.001 steps is
    // within the outer bound; piece units still require whole.
    expect(quantityWithinLimit(0.5)).toBe(true);
    expect(quantityValidForUnit(0.5, 'kilo')).toBe(true);
    expect(quantityValidForUnit(0.5, 'piece')).toBe(false);
  });
  it('إجمالي فوق سقف numeric(10,2) مرفوض قبل الكتابة', () => {
    expect(orderTotalWithinLimit(99999999.99)).toBe(true);
    expect(orderTotalWithinLimit(100000000)).toBe(false);
    expect(orderTotalWithinLimit(Number.NaN)).toBe(false);
  });
});

describe('R3-D203 COD المسلَّم محصَّل وقابل للاسترداد', () => {
  it('pending_cod + delivered = محصَّل؛ قبل التسليم لا', () => {
    expect(
      orderMoneyCollected({
        status: 'delivered',
        paymentStatus: 'pending_cod',
      }),
    ).toBe(true);
    expect(
      orderMoneyCollected({
        status: 'confirmed',
        paymentStatus: 'pending_cod',
      }),
    ).toBe(false);
    expect(
      orderMoneyCollected({ status: 'new', paymentStatus: 'pending_cod' }),
    ).toBe(false);
    expect(
      orderMoneyCollected({ status: 'confirmed', paymentStatus: 'paid' }),
    ).toBe(true);
    expect(
      orderMoneyCollected({
        status: 'cancelled',
        paymentStatus: 'pending_cod',
      }),
    ).toBe(false);
  });
  it('عمولة COD على الصافي بعد استرداد جزئي وكلي', () => {
    const cod = {
      status: 'delivered',
      paymentMethod: 'cash_on_delivery',
      paymentStatus: 'pending_cod',
      total: 150,
      subtotal: 150,
      cashOnDeliveryFee: 0,
      commissionRate: 10,
      commissionAccrues: true,
    };
    expect(orderMoney({ ...cod, approvedRefundAmount: 0 }).commission).toBe(15);
    expect(orderMoney({ ...cod, approvedRefundAmount: 50 }).commission).toBe(
      10,
    );
    expect(
      orderMoney({
        ...cod,
        paymentStatus: 'refunded',
        approvedRefundAmount: 150,
      }).commission,
    ).toBe(0);
    // قبل التسليم: لا عمولة أصلًا
    expect(
      orderMoney({
        ...cod,
        status: 'confirmed',
        approvedRefundAmount: 0,
      }).commission,
    ).toBe(0);
  });
});

describe('R3-D206 العربون مسقوف بالإجمالي', () => {
  it('500 على إجمالي 300 = 300، والأصغر كما هو', () => {
    expect(cappedDepositAmount(500, 300)).toBe(300);
    expect(cappedDepositAmount(100, 300)).toBe(100);
    expect(cappedDepositAmount(300, 300)).toBe(300);
    expect(cappedDepositAmount(0, 300)).toBe(0);
    expect(cappedDepositAmount(500, 0)).toBe(0);
    expect(cappedDepositAmount(null, 300)).toBe(0);
  });
});

describe('R3-D401 الماضي مرفوض عربيًا بتوقيت القاهرة', () => {
  const today = '2026-12-10';
  it('أمس و2020 مرفوضان', () => {
    expect(bookingPastError('2026-12-09', '09:00', today, 600)).toContain(
      'فات',
    );
    expect(bookingPastError('2020-01-01', '09:00', today, 600)).toContain(
      'فات',
    );
  });
  it('النهاردة بوقت فات مرفوض، وبوقت جاي مقبول، والمستقبل مقبول', () => {
    expect(bookingPastError(today, '09:00', today, 600)).toContain('فات');
    expect(bookingPastError(today, '15:00', today, 600)).toBeNull();
    expect(bookingPastError('2026-12-11', '09:00', today, 600)).toBeNull();
  });
  it('تاريخ غير حقيقي مرفوض', () => {
    expect(isRealDateStr('2027-02-30')).toBe(false);
    expect(isRealDateStr('2027-02-29')).toBe(false);
    expect(isRealDateStr('2028-02-29')).toBe(true);
    expect(isRealDateStr('garbage')).toBe(false);
  });
});

// R2-D101/D102 regression — decimal money rounding + partial-refund
// commission. Policy (money.ts): half-up away from zero to the
// piastre, exactly PostgreSQL ROUND(numeric, 2); commission is
// rounded PER LINE then summed, on the NET collected amount.
import { round2, commissionOf } from './money';
import { orderMoney, bookingMoney } from './finance/finance-buckets';
import { round2 as refundRound2 } from './refund-rules';
import { round2 as companyRound2 } from './people/delivery-company-math';
import { roundPrice } from './product-contract';

describe('R2-D102 decimal round2 (= PG ROUND numeric)', () => {
  it('10.05 at 10% is 1.01 everywhere, never float-drift 1.00', () => {
    expect(commissionOf(10.05, 10)).toBe(1.01);
    expect(round2(1.005)).toBe(1.01);
    expect(round2((10.05 * 10) / 100)).toBe(1.01);
  });

  it('half piasters round up, below-half down, negatives away from zero', () => {
    expect(round2(2.675)).toBe(2.68);
    expect(round2(0.125)).toBe(0.13);
    expect(round2(1.004)).toBe(1);
    expect(round2(1.0049)).toBe(1);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(-0.004)).toBe(0);
    expect(round2(0)).toBe(0);
    expect(round2(NaN)).toBe(0);
  });

  it('commission table matches decimal arithmetic', () => {
    expect(commissionOf(200, 10)).toBe(20);
    expect(commissionOf(150, 10)).toBe(15);
    expect(commissionOf(99.99, 12.5)).toBe(12.5);
    expect(commissionOf(333.33, 5)).toBe(16.67);
    expect(commissionOf(66.66, 12.5)).toBe(8.33);
    expect(commissionOf(33.33 * 3, 10)).toBe(10);
    expect(commissionOf(0.01, 10)).toBe(0);
    expect(commissionOf(10.05, 0)).toBe(0);
    expect(commissionOf(0, 10)).toBe(0);
  });

  it('per-line rounding then sum: two 10.05 orders = 2.02, not 2.01', () => {
    expect(round2(commissionOf(10.05, 10) + commissionOf(10.05, 10))).toBe(
      2.02,
    );
  });

  it('every money module shares the one rounding rule', () => {
    for (const v of [1.005, 2.675, 10.05, 0.125, -1.005, 99.995]) {
      expect(refundRound2(v)).toBe(round2(v));
      expect(companyRound2(v)).toBe(round2(v));
      expect(roundPrice(v)).toBe(round2(v));
    }
  });
});

describe('R2-D101 partial refund commission on net collected', () => {
  const base = {
    paymentMethod: 'instapay',
    paymentStatus: 'paid',
    total: 200,
    subtotal: 200,
    cashOnDeliveryFee: 0,
    commissionRate: 10,
    commissionAccrues: true,
  };

  it('undelivered (confirmed) partial 50/200: commission on 150 = 15', () => {
    const m = orderMoney({
      ...base,
      status: 'confirmed',
      approvedRefundAmount: 50,
    });
    expect(m.paid).toBe(200);
    expect(m.refunded).toBe(50);
    expect(m.netSales).toBe(150);
    expect(m.commission).toBe(15);
  });

  it('delivered partial 50/200: commission on 150 = 15', () => {
    const m = orderMoney({
      ...base,
      status: 'delivered',
      approvedRefundAmount: 50,
    });
    expect(m.commission).toBe(15);
  });

  it('repeated partials accumulate: 50 + 50 refunded => commission on 100', () => {
    const m = orderMoney({
      ...base,
      status: 'preparing',
      approvedRefundAmount: 100,
    });
    expect(m.commission).toBe(10);
  });

  it('full refund zeroes commission (delivered and cancelled)', () => {
    expect(
      orderMoney({
        ...base,
        status: 'delivered',
        paymentStatus: 'refunded',
        approvedRefundAmount: 200,
      }).commission,
    ).toBe(0);
    expect(
      orderMoney({
        ...base,
        status: 'cancelled',
        paymentStatus: 'refunded',
        approvedRefundAmount: 200,
      }).commission,
    ).toBe(0);
  });

  it('10.05 order at 10% through orderMoney is 1.01', () => {
    const m = orderMoney({
      ...base,
      status: 'confirmed',
      total: 10.05,
      subtotal: 10.05,
      approvedRefundAmount: 0,
    });
    expect(m.commission).toBe(1.01);
  });

  it('rental booking partial refund: commission on net collected', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'paid',
      totalPrice: 800,
      paidAmount: 800,
      approvedRefundAmount: 300,
      paymentMethod: 'instapay',
      commissionRate: 10,
      commissionAccrues: true,
    });
    expect(m.commission).toBe(50);
    const full = bookingMoney({
      status: 'cancelled',
      paymentStatus: 'refunded',
      totalPrice: 800,
      paidAmount: 800,
      approvedRefundAmount: 800,
      paymentMethod: 'instapay',
      commissionRate: 10,
      commissionAccrues: true,
    });
    expect(full.commission).toBe(0);
  });
});

// ultimate-money — integer-piastre core: exact string parsing, sums,
// whole-EGP policies, and the float counterexamples they fix.
import {
  toPiasters,
  parsePiastersStrict,
  fromPiasters,
  piastersToString,
  formatMoney,
  sumMoney,
  addMoney,
  subMoney,
  compareMoney,
  mulMoney,
  percentOf,
  percentOfWholeEgp,
  markupWholeEgp,
  DECIMAL_10_2_MAX_PIASTERS,
  DECIMAL_12_2_MAX_PIASTERS,
} from './money';
import { moneyAr } from './notification-copy';

describe('ultimate-money piastre core', () => {
  it('parses DB decimal strings exact, no Number() intermediate', () => {
    expect(toPiasters('10.05')).toBe(1005n);
    expect(toPiasters('99999999.99')).toBe(DECIMAL_10_2_MAX_PIASTERS);
    expect(toPiasters('9999999999.99')).toBe(DECIMAL_12_2_MAX_PIASTERS);
    expect(toPiasters('-0.05')).toBe(-5n);
    expect(toPiasters('١٢.٥٠')).toBe(1250n); // Arabic-Indic digits
    expect(toPiasters('1.005')).toBe(101n); // half-up away from zero
    expect(toPiasters('-1.005')).toBe(-101n);
    expect(toPiasters('0.004')).toBe(0n);
    expect(round2('2.675')).toBe(2.68);
    expect(commissionOf('10.05', '10')).toBe(1.01);
  });

  it('invalid input: lenient = 0 (legacy), strict = null', () => {
    for (const bad of [
      null,
      undefined,
      '',
      'abc',
      '1,000.00',
      NaN,
      Infinity,
      '1e999',
    ]) {
      expect(toPiasters(bad as never)).toBe(0n);
      expect(parsePiastersStrict(bad as never)).toBeNull();
    }
    expect(parsePiastersStrict('0')).toBe(0n);
    expect(parsePiastersStrict(0)).toBe(0n);
  });

  it('sums/subtractions are exact where float drifts', () => {
    expect(sumMoney([0.1, 0.2])).toBe(0.3);
    expect(sumMoney(Array.from({ length: 100_000 }, () => 0.01))).toBe(1000);
    expect(addMoney('99999999.99', '0.01')).toBe(100000000);
    expect(subMoney('0.3', '0.1')).toBe(0.2);
    expect(subMoney(100, 99.99)).toBe(0.01);
    expect(compareMoney('10.00', 10)).toBe(0);
    expect(compareMoney('10.01', '10.00')).toBe(1);
    expect(compareMoney(0, '0.01')).toBe(-1);
  });

  it('multiply/percent exact incl. fractional rates and negatives', () => {
    expect(mulMoney(19.99, 3)).toBe(59.97);
    expect(mulMoney('10.05', '0.5')).toBe(5.03);
    expect(percentOf(10.05, 10)).toBe(1.01);
    expect(percentOf('333.33', '12.5')).toBe(41.67);
    expect(percentOf(100, '0.75')).toBe(0.75);
    expect(percentOf(-10.05, 10)).toBe(-1.01);
    expect(percentOf(10.05, -10)).toBe(-1.01);
    expect(percentOf(100, 1e1)).toBe(10); // exponent-form rate
  });

  it('whole-EGP policies fix float half-boundary counterexamples', () => {
    // Math.round(50 * 1.15) === 57 in float; exact 57.5 -> 58.
    expect(markupWholeEgp(50, 15)).toBe(58);
    expect(markupWholeEgp(90, 15)).toBe(104);
    expect(markupWholeEgp(100, 20)).toBe(120);
    expect(markupWholeEgp('100.50', '12.5')).toBe(113); // 113.0625
    // Math.round((36.8 * 93.75) / 100) === 34 in float; exact 34.5 -> 35.
    expect(percentOfWholeEgp(36.8, 93.75)).toBe(35);
    expect(percentOfWholeEgp(245, 10)).toBe(25); // 24.5 -> 25 (pinned policy)
  });

  it('formatting exact, round-trips through piasters', () => {
    expect(formatMoney('1.005')).toBe('1.01');
    expect(formatMoney(-0.004)).toBe('0.00');
    expect(formatMoney('99999999.99')).toBe('99999999.99');
    expect(piastersToString(-5n)).toBe('-0.05');
    expect(fromPiasters(101n)).toBe(1.01);
    expect(moneyAr(1.005)).toBe('1.01 جنيه');
    expect(moneyAr('250.00')).toBe('250 جنيه');
    expect(moneyAr('abc')).toBe('مبلغ غير محدد');
  });
});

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
    expect(round2(10.05 * 10 / 100)).toBe(1.01);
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
    expect(round2(commissionOf(10.05, 10) + commissionOf(10.05, 10))).toBe(2.02);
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
    paymentMethod: 'instapay', paymentStatus: 'paid',
    total: 200, subtotal: 200, cashOnDeliveryFee: 0,
    commissionRate: 10, commissionAccrues: true,
  };

  it('undelivered (confirmed) partial 50/200: commission on 150 = 15', () => {
    const m = orderMoney({ ...base, status: 'confirmed', approvedRefundAmount: 50 });
    expect(m.paid).toBe(200);
    expect(m.refunded).toBe(50);
    expect(m.netSales).toBe(150);
    expect(m.commission).toBe(15);
  });

  it('delivered partial 50/200: commission on 150 = 15', () => {
    const m = orderMoney({ ...base, status: 'delivered', approvedRefundAmount: 50 });
    expect(m.commission).toBe(15);
  });

  it('repeated partials accumulate: 50 + 50 refunded => commission on 100', () => {
    const m = orderMoney({ ...base, status: 'preparing', approvedRefundAmount: 100 });
    expect(m.commission).toBe(10);
  });

  it('full refund zeroes commission (delivered and cancelled)', () => {
    expect(orderMoney({
      ...base, status: 'delivered', paymentStatus: 'refunded', approvedRefundAmount: 200,
    }).commission).toBe(0);
    expect(orderMoney({
      ...base, status: 'cancelled', paymentStatus: 'refunded', approvedRefundAmount: 200,
    }).commission).toBe(0);
  });

  it('10.05 order at 10% through orderMoney is 1.01', () => {
    const m = orderMoney({
      ...base, status: 'confirmed', total: 10.05, subtotal: 10.05, approvedRefundAmount: 0,
    });
    expect(m.commission).toBe(1.01);
  });

  it('rental booking partial refund: commission on net collected', () => {
    const m = bookingMoney({
      status: 'confirmed', paymentStatus: 'paid', totalPrice: 800,
      paidAmount: 800, approvedRefundAmount: 300, paymentMethod: 'instapay',
      commissionRate: 10, commissionAccrues: true,
    });
    expect(m.commission).toBe(50);
    const full = bookingMoney({
      status: 'cancelled', paymentStatus: 'refunded', totalPrice: 800,
      paidAmount: 800, approvedRefundAmount: 800, paymentMethod: 'instapay',
      commissionRate: 10, commissionAccrues: true,
    });
    expect(full.commission).toBe(0);
  });
});

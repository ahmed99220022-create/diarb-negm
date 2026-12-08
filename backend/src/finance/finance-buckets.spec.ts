// Unit tests for the finance bucket / totals pure functions
// (role-audit fix round, S1 / F7 / F8 / F11). Pure functions —
// no Nest, no DB (same pattern as role-permissions.spec.ts).
import {
  orderBucket, bookingBucket, orderMoney, bookingMoney, computeTotals,
  isDirectPaymentMethod, isCodPaymentMethod,
} from './finance-buckets';

describe('finance buckets', () => {
  it('sold order statuses bucket as sold', () => {
    for (const s of ['confirmed', 'preparing', 'with_courier', 'on_way', 'delivered']) {
      expect(orderBucket(s, 0)).toBe('sold');
    }
  });
  it('new / awaiting orders bucket as pending, cancelled as cancelled', () => {
    expect(orderBucket('new', 0)).toBe('pending');
    expect(orderBucket('awaiting_payment_confirmation', 0)).toBe('pending');
    expect(orderBucket('cancelled', 0)).toBe('cancelled');
  });
  it('an approved refund wins over any status', () => {
    expect(orderBucket('delivered', 50)).toBe('refunded');
    expect(orderBucket('cancelled', 50)).toBe('refunded');
    expect(bookingBucket('confirmed', 100)).toBe('refunded');
  });
  it('a cancelled unpaid order stays cancelled, never refunded', () => {
    expect(orderBucket('cancelled', 0)).toBe('cancelled');
    expect(bookingBucket('cancelled', 0)).toBe('cancelled');
    expect(bookingBucket('no_show', 0)).toBe('cancelled');
  });
  it('sold / pending booking statuses', () => {
    expect(bookingBucket('confirmed', 0)).toBe('sold');
    expect(bookingBucket('completed', 0)).toBe('sold');
    expect(bookingBucket('awaiting_payment_confirmation', 0)).toBe('pending');
  });
});

describe('order money', () => {
  const base = {
    status: 'confirmed', paymentMethod: 'vodafone_cash', paymentStatus: 'paid',
    total: 100, subtotal: 100, cashOnDeliveryFee: 15,
    approvedRefundAmount: 0, commissionRate: 10, commissionAccrues: true,
  };
  it('a paid direct order: paid = total, supplied = subtotal, commission 10%', () => {
    const m = orderMoney(base);
    expect(m.paid).toBe(100);
    expect(m.supplied).toBe(100);
    expect(m.hold).toBe(0);
    expect(m.commission).toBe(10);
    expect(m.gross).toBe(115);
  });
  it('a subscription-only vendor accrues no commission even with a stored rate', () => {
    const m = orderMoney({ ...base, commissionAccrues: false });
    expect(m.commission).toBe(0);
  });
  it('a COD order pays nothing until delivered, then total (fee is courier money, not paid)', () => {
    const cod = { ...base, paymentMethod: 'cash_on_delivery', paymentStatus: 'pending_cod', commissionRate: 10 };
    expect(orderMoney({ ...cod, status: 'new' }).paid).toBe(0);
    expect(orderMoney({ ...cod, status: 'new' }).hold).toBe(100);
    expect(orderMoney({ ...cod, status: 'new' }).commission).toBe(0);
    const delivered = orderMoney({ ...cod, status: 'delivered' });
    expect(delivered.paid).toBe(100);
    expect(delivered.hold).toBe(0);
    expect(delivered.supplied).toBe(100);
  });
  it('a receipt-submitted order holds its total', () => {
    const m = orderMoney({ ...base, status: 'awaiting_payment_confirmation', paymentStatus: 'receipt_submitted' });
    expect(m.hold).toBe(100);
    expect(m.paid).toBe(0);
    expect(m.supplied).toBe(0);
  });
  it('a fully refunded order: paid stays the money received, refunded subtracts it once — net sales 0, not negative', () => {
    // المرتجع السالب (2026-12-08): الإلغاء يخصم من مبيعات التاجر
    // بقيمة المبلغ المسترد مرة واحدة — قبل الإصلاح كان السطر يعطي
    // paid=0 مع refunded=المبلغ فينزل صافي مبيعاته إلى سالب المبلغ.
    const m = orderMoney({ ...base, status: 'cancelled', paymentStatus: 'refunded', approvedRefundAmount: 100 });
    expect(m.paid).toBe(100);
    expect(m.refunded).toBe(100);
    expect(m.netSales).toBe(0);
    expect(m.hold).toBe(0);
    expect(m.supplied).toBe(0);
  });
  it('a partially refunded order: paid is the original total received, net is what the vendor keeps', () => {
    // القبول الجزئي يقلّل total الطلب؛ paid يجب أن يبقى الإجمالي
    // الأصلي المستلم، وإلا حُسب المرتجع مرتين (مرة في تقليل total
    // ومرة في عمود refunded).
    const m = orderMoney({ ...base, total: 80, subtotal: 80, approvedRefundAmount: 20, paidTotal: 100 });
    expect(m.paid).toBe(100);
    expect(m.refunded).toBe(20);
    expect(m.netSales).toBe(80);
  });
  it('a cancelled order holds nothing and supplies nothing', () => {
    const m = orderMoney({ ...base, status: 'cancelled', paymentStatus: 'awaiting_payment_confirmation' });
    expect(m.hold).toBe(0);
    expect(m.supplied).toBe(0);
    expect(m.paid).toBe(0);
  });
});

describe('booking money', () => {
  it('a paid booking: paid = paidAmount when present, supplied = total', () => {
    const m = bookingMoney({ status: 'confirmed', paymentStatus: 'paid', totalPrice: 500, paidAmount: 500, approvedRefundAmount: 0 });
    expect(m.paid).toBe(500);
    expect(m.supplied).toBe(500);
    expect(m.commission).toBe(0);
  });
  it('a partially-paid booking pays only the paid portion, holds the rest', () => {
    const m = bookingMoney({ status: 'confirmed', paymentStatus: 'partially_paid', totalPrice: 500, paidAmount: 200, approvedRefundAmount: 0 });
    expect(m.paid).toBe(200);
    expect(m.hold).toBe(0);
  });
  it('a refunded booking: paid stays the money received, net is zero after a full refund', () => {
    const m = bookingMoney({ status: 'cancelled', paymentStatus: 'refunded', totalPrice: 500, paidAmount: 500, approvedRefundAmount: 500 });
    expect(m.paid).toBe(500);
    expect(m.refunded).toBe(500);
    expect(m.netSales).toBe(0);
  });
  it('a deposit-only refunded booking: net is zero (deposit received, deposit returned)', () => {
    const m = bookingMoney({ status: 'cancelled', paymentStatus: 'refunded', totalPrice: 500, paidAmount: 200, approvedRefundAmount: 200 });
    expect(m.paid).toBe(200);
    expect(m.refunded).toBe(200);
    expect(m.netSales).toBe(0);
  });
  it('a receipt-submitted booking holds the unpaid remainder', () => {
    const m = bookingMoney({ status: 'awaiting_payment_confirmation', paymentStatus: 'receipt_submitted', totalPrice: 500, paidAmount: 0, approvedRefundAmount: 0 });
    expect(m.hold).toBe(500);
    expect(m.paid).toBe(0);
  });
});

describe('payment method helpers', () => {
  it('direct vs COD', () => {
    expect(isDirectPaymentMethod('vodafone_cash')).toBe(true);
    expect(isDirectPaymentMethod('instapay')).toBe(true);
    expect(isDirectPaymentMethod('cash_on_delivery')).toBe(false);
    expect(isCodPaymentMethod('cash_on_delivery')).toBe(true);
    expect(isCodPaymentMethod('vodafone_cash')).toBe(false);
  });
});

describe('computeTotals', () => {
  it('profit follows paid + subscription + adRevenue - commission - refunded - costs', () => {
    const t = computeTotals({
      lines: [
        { paid: 100, supplied: 100, hold: 0, refunded: 0, commission: 10, gross: 115, netSales: 100 },
        { paid: 0, supplied: 0, hold: 50, refunded: 20, commission: 0, gross: 50, netSales: -20 },
      ],
      buckets: ['sold', 'refunded'],
      subscription: 300, adRevenue: 150, costs: 40,
    });
    expect(t.count).toBe(2);
    expect(t.soldCount).toBe(1);
    expect(t.refundedCount).toBe(1);
    expect(t.paid).toBe(100);
    expect(t.hold).toBe(50);
    expect(t.refunded).toBe(20);
    expect(t.netSales).toBe(80);
    expect(t.commission).toBe(10);
    expect(t.gross).toBe(165);
    expect(t.profit).toBe(100 + 300 + 150 - 10 - 20 - 40);
    expect(t.profitFormula).toBe('paid + subscription + adRevenue - commission - refunded - costs');
  });
});

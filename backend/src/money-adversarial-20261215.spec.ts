// Money adversarial audit 2026-12-15 — pure collected-cap proofs.
// Split order: total 200, deposit 50 collected, balance 150 on delivery.
import { orderCollectedAmount, computeOrderRefund } from './refund-rules';
import { orderMoney } from './finance/finance-buckets';

const split = {
  paymentStatus: 'paid',
  paymentModeSnapshot: 'split_cash',
  amountDueNow: 50,
  balanceDue: 150,
  total: 200,
};

describe('orderCollectedAmount (split deposit cap)', () => {
  it('pre-delivery split collects deposit only, never total', () => {
    expect(orderCollectedAmount({ ...split, status: 'confirmed' })).toBe(50);
    expect(orderCollectedAmount({ ...split, status: 'cancelled' })).toBe(50);
    expect(orderCollectedAmount({ ...split, status: 'preparing' })).toBe(50);
  });
  it('delivered split collects deposit + balance', () => {
    expect(orderCollectedAmount({ ...split, status: 'delivered' })).toBe(200);
  });
  it('partial-accept reduced total: collected stays historical', () => {
    // Removed 180, refunded 30, total now 20, balance 0.
    expect(
      orderCollectedAmount({
        status: 'confirmed',
        paymentStatus: 'paid',
        paymentModeSnapshot: 'split_cash',
        amountDueNow: 50,
        balanceDue: 0,
        total: 20,
      }),
    ).toBe(50);
    expect(
      orderCollectedAmount({
        status: 'delivered',
        paymentStatus: 'paid',
        paymentModeSnapshot: 'split_cash',
        amountDueNow: 50,
        balanceDue: 0,
        total: 20,
      }),
    ).toBe(50);
  });
  it('online_full / legacy / COD / unpaid unchanged', () => {
    expect(
      orderCollectedAmount({
        status: 'confirmed',
        paymentStatus: 'paid',
        paymentModeSnapshot: 'online_full',
        amountDueNow: 200,
        balanceDue: 0,
        total: 170,
      }),
    ).toBe(200); // original snapshot after partial reduction
    expect(
      orderCollectedAmount({
        status: 'confirmed',
        paymentStatus: 'paid',
        paymentModeSnapshot: null,
        amountDueNow: 0,
        balanceDue: 0,
        total: 200,
      }),
    ).toBe(200);
    expect(
      orderCollectedAmount({
        status: 'delivered',
        paymentStatus: 'pending_cod',
        paymentModeSnapshot: 'cash_full',
        amountDueNow: 0,
        balanceDue: 200,
        total: 200,
      }),
    ).toBe(200);
    expect(
      orderCollectedAmount({
        status: 'confirmed',
        paymentStatus: 'pending_cod',
        paymentModeSnapshot: 'cash_full',
        amountDueNow: 0,
        balanceDue: 200,
        total: 200,
      }),
    ).toBe(0);
    expect(
      orderCollectedAmount({
        ...split,
        status: 'confirmed',
        paymentStatus: 'receipt_submitted',
      }),
    ).toBe(0);
    expect(
      orderCollectedAmount({
        ...split,
        status: 'confirmed',
        amountDueNow: -50,
      }),
    ).toBe(0);
  });
  it('refund computation on collected deposit is 50, not 200', () => {
    const comp = computeOrderRefund({
      paid: true,
      paidAmount: orderCollectedAmount({ ...split, status: 'confirmed' }),
      orderStatus: 'confirmed',
    });
    expect(comp.amount).toBe(50);
  });
});

describe('orderMoney split (paid / hold / commission)', () => {
  const base = {
    status: 'confirmed',
    paymentMethod: 'instapay',
    paymentStatus: 'paid',
    total: 200,
    subtotal: 200,
    cashOnDeliveryFee: 0,
    approvedRefundAmount: 0,
    commissionRate: 10,
    commissionAccrues: true,
    paymentModeSnapshot: 'split_cash',
    amountDueNow: 50,
    balanceDue: 150,
  };
  it('pre-delivery: paid=deposit, hold=balance cash, commission on deposit', () => {
    const m = orderMoney(base);
    expect(m.paid).toBe(50);
    expect(m.paidOnline).toBe(50);
    expect(m.paidCash).toBe(0);
    expect(m.hold).toBe(150);
    expect(m.holdCash).toBe(150);
    expect(m.holdOnline).toBe(0);
    expect(m.commission).toBe(5);
    expect(m.netSales).toBe(50);
  });
  it('delivered split_cash: paid total split online/cash, commission full', () => {
    const m = orderMoney({ ...base, status: 'delivered' });
    expect(m.paid).toBe(200);
    expect(m.paidOnline).toBe(50);
    expect(m.paidCash).toBe(150);
    expect(m.hold).toBe(0);
    expect(m.commission).toBe(20);
  });
  it('cancelled split with deposit refund: net zero, no commission', () => {
    const m = orderMoney({
      ...base,
      status: 'cancelled',
      paymentStatus: 'refunded',
      approvedRefundAmount: 50,
    });
    expect(m.paid).toBe(50);
    expect(m.refunded).toBe(50);
    expect(m.netSales).toBe(0);
    expect(m.commission).toBe(0);
  });
  it('legacy full-paid unchanged', () => {
    const m = orderMoney({
      ...base,
      paymentModeSnapshot: null,
      amountDueNow: 0,
      balanceDue: 0,
    });
    expect(m.paid).toBe(200);
    expect(m.commission).toBe(20);
    expect(m.hold).toBe(0);
  });
});

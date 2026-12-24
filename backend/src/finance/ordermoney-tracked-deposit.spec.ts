// orderMoney tracked-deposit patch (N1-N22) + F1-F6 hardening.
// Synthetic pure-function cases only — no DB, no Nest.
import { orderMoney, computeTotals, OrderMoneyInput } from './finance-buckets';

const base: OrderMoneyInput = {
  status: 'confirmed',
  paymentMethod: 'vodafone_cash',
  paymentStatus: 'partially_paid',
  total: 1000,
  subtotal: 1000,
  cashOnDeliveryFee: 0,
  approvedRefundAmount: 0,
  commissionRate: 10,
  commissionAccrues: true,
  paymentModeSnapshot: null,
  amountDueNow: 300,
  balanceDue: 700,
};
const om = (over: Partial<OrderMoneyInput> = {}) =>
  orderMoney({ ...base, ...over });

describe('orderMoney tracked deposit (N1-N22 base)', () => {
  it('B snapshot=null partial: paid=deposit, hold unknown-method, commission on deposit', () => {
    const m = om();
    expect(m.paid).toBe(300);
    expect(m.hold).toBe(700);
    expect(m.holdOnline).toBe(0);
    expect(m.holdCash).toBe(0);
    expect(m.holdUnknownMethod).toBe(700);
    expect(m.netSales).toBe(300);
    expect(m.commission).toBe(30);
    expect(m.exceptions).toEqual([]);
  });
  it('A split_online / split_cash buckets unchanged', () => {
    expect(om({ paymentModeSnapshot: 'split_online' }).holdOnline).toBe(700);
    expect(om({ paymentModeSnapshot: 'split_cash' }).holdCash).toBe(700);
  });
  it('F online_full partial: balance is unknown hold, not vanished', () => {
    const m = om({ paymentModeSnapshot: 'online_full' });
    expect(m.paid).toBe(300);
    expect(m.hold).toBe(700);
    expect(m.holdUnknownMethod).toBe(700);
  });
  it('H/N13 cancelled refunded tracked deposit nets 0, not phantom 700', () => {
    const m = om({
      status: 'cancelled',
      paymentStatus: 'refunded',
      approvedRefundAmount: 300,
    });
    expect(m.paid).toBe(300);
    expect(m.hold).toBe(0);
    expect(m.netSales).toBe(0);
    expect(m.commission).toBe(0);
  });
  it('C/G untracked due=0/null stays legacy byte-identical (Ahmed/Hassan decision open)', () => {
    for (const amountDueNow of [0, null, '0.00']) {
      const m = om({
        status: 'cancelled',
        paymentStatus: 'refunded',
        amountDueNow,
        approvedRefundAmount: 300,
      });
      expect(m.paid).toBe(1000);
      expect(m.netSales).toBe(700);
      expect(m.exceptions).toEqual([]);
    }
  });
  it('N4/N22 surplus liability; refund returns surplus first (X1/V22)', () => {
    const m = om({ total: 250, subtotal: 250, balanceDue: 700 });
    expect(m.paid).toBe(250);
    expect(m.depositSurplusLiability).toBe(50);
    expect(m.netSales).toBe(250);
    const r = om({
      total: 250,
      subtotal: 250,
      status: 'cancelled',
      paymentStatus: 'refunded',
      approvedRefundAmount: 30,
    });
    expect(r.depositSurplusLiability).toBe(20);
    expect(r.netSales).toBe(250);
    const z = om({ total: 0, subtotal: 0 });
    expect(z.paid).toBe(0);
    expect(z.depositSurplusLiability).toBe(300);
  });
  it('N5/N6/N7/N8 balance evidence: stale/absent/zero/corrupt', () => {
    const stale = om({ total: 1200, subtotal: 1200 });
    expect(stale.hold).toBe(700);
    expect(stale.unbucketedBalance).toBe(200);
    expect(stale.exceptions).toContain('PARTIAL_SUM_MISMATCH_STALE_BALANCE');
    const absent = om({ total: 1200, subtotal: 1200, balanceDue: null });
    expect(absent.hold).toBe(900);
    expect(absent.exceptions).toEqual([]);
    const zero = om({ balanceDue: 0 });
    expect(zero.hold).toBe(0);
    expect(zero.unbucketedBalance).toBe(700);
    expect(zero.exceptions).toContain('BALANCE_DUE_ZERO_CONTRADICTION');
    const neg = om({ balanceDue: -100 });
    expect(neg.hold).toBe(0);
    expect(neg.unbucketedBalance).toBe(700);
    expect(neg.exceptions).toContain('INVALID_BALANCE_DUE');
  });
  it('N12 refund above paid: net floored, excess flagged', () => {
    const m = om({
      status: 'cancelled',
      paymentStatus: 'refunded',
      approvedRefundAmount: 400,
    });
    expect(m.netSales).toBe(0);
    expect(m.excessRefund).toBe(100);
    expect(m.exceptions).toContain('REFUND_EXCEEDS_PAID');
  });
  it('computeTotals carries holdUnknownMethod (hold reconciles)', () => {
    const t = computeTotals({
      lines: [om()],
      buckets: ['sold'],
      subscription: 0,
      adRevenue: 0,
      costs: 0,
    });
    expect(t.hold).toBe(700);
    expect(t.holdUnknownMethod).toBe(700);
    expect(t.hold).toBe(t.holdOnline + t.holdCash + t.holdUnknownMethod);
  });
});

describe('F1 corrupt amountDueNow never inflates / never coerces', () => {
  it.each([0.004, '', ' ', [], [300], true, NaN, Infinity, -300, 1e308])(
    'due=%p -> paidKnown=false, paid/net/commission 0, flagged',
    (amountDueNow) => {
      const m = om({ amountDueNow });
      expect(m.paidKnown).toBe(false);
      expect(m.paid).toBe(0);
      expect(m.netSales).toBe(0);
      expect(m.commission).toBe(0);
      expect(m.hold).toBe(700);
      expect(m.holdUnknownMethod).toBe(700);
      expect(m.unbucketedBalance).toBe(300);
      expect(m.exceptions).toContain('INVALID_AMOUNT_DUE_NOW');
    },
  );
  it('numeric string deposit (DB decimal) still tracked', () => {
    const m = om({ amountDueNow: '300.00', balanceDue: '700.00' });
    expect(m.paid).toBe(300);
    expect(m.hold).toBe(700);
    expect(m.exceptions).toEqual([]);
  });
});

describe('F2/F3 corrupt due with cancellation / stale balance', () => {
  it('V6 cancelled+refunded+NaN due: unbucketed 0, refund visible+flagged', () => {
    const m = om({
      status: 'cancelled',
      paymentStatus: 'refunded',
      amountDueNow: NaN,
      approvedRefundAmount: 300,
    });
    expect(m.paidKnown).toBe(false);
    expect(m.hold).toBe(0);
    expect(m.unbucketedBalance).toBe(0);
    expect(m.refunded).toBe(300);
    expect(m.netSales).toBe(0);
    expect(m.exceptions).toContain('INVALID_AMOUNT_DUE_NOW');
    expect(m.exceptions).toContain('REFUND_WITH_UNKNOWN_PAID');
  });
  it('V7 Infinity due + balance 5000: hold capped at total and flagged', () => {
    const m = om({ amountDueNow: Infinity, balanceDue: 5000 });
    expect(m.hold).toBe(1000);
    expect(m.unbucketedBalance).toBe(0);
    expect(m.exceptions).toContain('BALANCE_DUE_EXCEEDS_REMAINDER');
  });
});

describe('F4 refunded without cancellation / delivered corruption flag', () => {
  it('V9 refunded+confirmed tracked deposit nets 0 (reachable: approveRefund/card)', () => {
    const m = om({ paymentStatus: 'refunded', approvedRefundAmount: 300 });
    expect(m.paid).toBe(300);
    expect(m.netSales).toBe(0);
    expect(m.commission).toBe(0);
    expect(m.hold).toBe(0);
  });
  it('V25 delivered partially_paid NaN due is flagged, legacy money kept', () => {
    const m = om({ status: 'delivered', amountDueNow: NaN });
    expect(m.exceptions).toContain('INVALID_AMOUNT_DUE_NOW');
    expect(Number.isFinite(m.paid)).toBe(true);
    expect(Number.isFinite(m.netSales)).toBe(true);
  });
});

describe('F5 corrupt total / magnitudes never leak NaN/Infinity/negative', () => {
  it('V13 negative total: zeroed+flagged, surplus shown, nothing negative', () => {
    const m = om({ total: -100, subtotal: -100 });
    expect(m.exceptions).toContain('INVALID_TOTAL');
    expect(m.paid).toBe(0);
    expect(m.netSales).toBe(0);
    expect(m.gross).toBe(0);
    expect(m.unbucketedBalance).toBe(0);
    expect(m.depositSurplusLiability).toBe(300);
  });
  it('V14 NaN total: flagged, all finite', () => {
    const m = om({ total: NaN, subtotal: NaN });
    expect(m.exceptions).toContain('INVALID_TOTAL');
    for (const v of [m.paid, m.hold, m.netSales, m.gross, m.commission])
      expect(Number.isFinite(v)).toBe(true);
  });
  it('V15 due 1e308: invalid, no Infinity surplus', () => {
    const m = om({ total: 250, subtotal: 250, amountDueNow: 1e308 });
    expect(m.paidKnown).toBe(false);
    expect(Number.isFinite(m.depositSurplusLiability)).toBe(true);
    expect(m.exceptions).toContain('INVALID_AMOUNT_DUE_NOW');
  });
  it('V16 refund 1e308: flagged invalid, finite excess/net', () => {
    const m = om({
      status: 'cancelled',
      paymentStatus: 'refunded',
      approvedRefundAmount: 1e308,
    });
    expect(m.exceptions).toContain('INVALID_REFUND');
    expect(m.refunded).toBe(0);
    expect(Number.isFinite(m.excessRefund)).toBe(true);
    expect(Number.isFinite(m.netSales)).toBe(true);
  });
});

describe('F6 refund contradictions are flagged', () => {
  it('V11 refunded+cancelled with refund 0', () => {
    const m = om({
      status: 'cancelled',
      paymentStatus: 'refunded',
      approvedRefundAmount: 0,
    });
    expect(m.exceptions).toContain('REFUNDED_WITHOUT_REFUND_AMOUNT');
    expect(m.paid).toBe(300);
  });
  it('V12 deposit fully refunded, order alive, balance still due', () => {
    const m = om({ approvedRefundAmount: 300 });
    expect(m.netSales).toBe(0);
    expect(m.commission).toBe(0);
    expect(m.hold).toBe(700);
    expect(m.exceptions).toContain('DEPOSIT_REFUNDED_BALANCE_STILL_DUE');
  });
  it('V28 refund empty string is corruption, not zero', () => {
    const m = om({
      status: 'cancelled',
      paymentStatus: 'refunded',
      approvedRefundAmount: '',
    });
    expect(m.exceptions).toContain('INVALID_REFUND');
    expect(m.refunded).toBe(0);
  });
});

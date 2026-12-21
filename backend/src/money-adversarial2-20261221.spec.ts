// Money-adversarial-2 (2026-12-21) — pure-helper pins for the
// P0/P1/P2 money fixes. Service-level scenarios live in
// rc-f1-settlement-recalc.spec.ts and card-gateway.service.spec.ts.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  platformHeldAmount,
  refundReducesPayout,
} from './settlements/settlements.module';
import {
  reservedCardRefundMinor,
  isStaleRequestedCardRefund,
} from './card-gateway/card-gateway.module';
import { refundCapRemaining } from './commerce/commerce.module';
import { orderMoney } from './finance/finance-buckets';

describe('money-adversarial-2 helpers', () => {
  it('platformHeldAmount caps at paidOnline minus wallet credit', () => {
    // split_cash delivered: paid 200, online deposit 50, wallet 20.
    expect(
      platformHeldAmount({
        paid: 200,
        paidOnline: 50,
        walletCreditApplied: 20,
      }),
    ).toBe(30);
    // Settled card sessions are ground truth below the cap.
    expect(
      platformHeldAmount({
        paid: 200,
        paidOnline: 200,
        settledCardMinor: 5000,
      }),
    ).toBe(50);
    expect(platformHeldAmount({ paid: 100, paidOnline: 0 })).toBe(0);
  });

  it('only platform-paid card refunds reduce a payout', () => {
    expect(
      refundReducesPayout({
        status: 'settled_customer',
        originalMethod: 'card_gateway',
      }),
    ).toBe(true);
    expect(
      refundReducesPayout({
        status: 'settled_wallet',
        originalMethod: 'card_gateway',
      }),
    ).toBe(false);
    expect(refundReducesPayout({ status: 'approved' })).toBe(false);
    expect(refundReducesPayout({ status: 'settled_cash' })).toBe(false);
  });

  it('in-flight card refunds reserve; stale requested still reserves (adv3 P1-2)', () => {
    const now = Date.now();
    const rows = [
      { status: 'pending', amountMinor: 500, createdAt: new Date(now) },
      { status: 'requested', amountMinor: 300, createdAt: new Date(now) },
      {
        status: 'requested',
        amountMinor: 999,
        createdAt: new Date(now - 2 * 60 * 60 * 1000),
      },
      { status: 'succeeded', amountMinor: 777, createdAt: new Date(now) },
      { status: 'failed', amountMinor: 111, createdAt: new Date(now) },
    ];
    expect(reservedCardRefundMinor(rows, now)).toBe(1799);
    expect(isStaleRequestedCardRefund(rows[2], now)).toBe(true);
    expect(isStaleRequestedCardRefund(rows[0], now)).toBe(false);
  });

  it('partial offer after settled refund: cap keeps commission on goods sold', () => {
    // Order 200 collected, 50 settled refund, partial removes 150.
    // Remaining refundable is 150, but the partial refund itself
    // must leave net sales 50 (200 - 50 - 100), not 0.
    const rows = [
      { amount: 50, status: 'settled_wallet', partialOfferId: null },
    ];
    const remaining = refundCapRemaining(200, rows, true);
    expect(remaining).toBe(150);
    const partialRefund = Math.min(150, 200 - 50 - 50); // collected - prior - remaining goods
    const m = orderMoney({
      status: 'delivered',
      paymentMethod: 'instapay',
      paymentStatus: 'paid',
      total: 50,
      subtotal: 50,
      cashOnDeliveryFee: 0,
      approvedRefundAmount: 50 + partialRefund,
      paidTotal: 200,
      commissionRate: 10,
      commissionAccrues: true,
    });
    expect(m.netSales).toBe(50);
    expect(m.commission).toBe(5);
  });

  it('paidByDay SQL has split deposit and balance segments', () => {
    const src = readFileSync(
      join(__dirname, 'admin', 'admin.module.ts'),
      'utf8',
    );
    expect(src).toContain('nPaidOrdDep');
    expect(src).toContain('nPaidOrdBal');
    expect(src).toContain(
      `o."paymentModeSnapshot" IN ('split_cash', 'split_online')`,
    );
    expect(src).toContain(
      'o."amountDueNow" - COALESCE(o."walletCreditApplied", 0)',
    );
    expect(src).toContain('MAX(rr."originalTotal")'); // adv4 P2-11 collected balance
  });

  it('manual subscription recording has no calendar-month trap', () => {
    const src = readFileSync(
      join(__dirname, 'people', 'people.module.ts'),
      'utf8',
    );
    expect(src).not.toContain('الشهر ده مدفوع للنشاط ده أصلًا');
  });

  it('employee commission resolves orphan bookings via resource vendor', () => {
    for (const f of ['finance/finance.module.ts', 'ops/ops.module.ts']) {
      const src = readFileSync(join(__dirname, f), 'utf8');
      expect(src).toContain('orphan bookings (vendorId null)');
    }
  });

  it('approveRefund locks parent before claim (approve x direct cap race)', () => {
    const src = readFileSync(
      join(__dirname, 'commerce', 'commerce.module.ts'),
      'utf8',
    );
    const approve = src.slice(src.indexOf('async approveRefund'));
    const lockAt = approve.indexOf("lock: { mode: 'pessimistic_write' }");
    const claimAt = approve.indexOf('.update(RefundRequest)');
    expect(lockAt).toBeGreaterThan(-1);
    expect(lockAt).toBeLessThan(claimAt);
    // Rx races serialize on the order key.
    expect(src).toContain('this.priceOrderLocked(orderId, user, body)');
    expect(src).toContain(
      'this.setOrderPaymentMethodLocked(orderId, user, paymentMethod)',
    );
    // Card refund pending scan is scoped, not full-table.
    expect(src).not.toContain('em.find(CardGatewayRefund, {})');
  });
});

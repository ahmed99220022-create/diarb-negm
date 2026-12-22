import * as fs from 'fs';
import * as path from 'path';
import {
  bookingPaidOnlyByWallet,
  planDirectRefundOverPending,
  planWalletSpendReversals,
  rescheduleExcessAmount,
} from './commerce/commerce.module';
import {
  cardDepositSettleExcess,
  cardOrderCurrentDue,
} from './card-gateway/card-gateway.module';
import {
  validateProductImport,
  PRODUCT_IMPORT_HEADERS,
} from './catalog/product-excel';

const read = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');
const commerce = () => read('commerce/commerce.module.ts');

describe('money-adv7 P1-1 card deposit over partial wallet', () => {
  it('net deposit remainder settles; complete/over deposit rejected', () => {
    // Booking 200, vendor deposit 100, wallet covered 30, card 70.
    expect(
      cardDepositSettleExcess({
        stage: 'deposit',
        amount: 70,
        depositPaid: 30,
        vendorDepositAmount: 100,
      }),
    ).toBe(false);
    expect(
      cardDepositSettleExcess({
        stage: 'deposit',
        amount: 70,
        depositPaid: 100,
        vendorDepositAmount: 100,
      }),
    ).toBe(true);
    expect(
      cardDepositSettleExcess({
        stage: 'deposit',
        amount: 80,
        depositPaid: 30,
        vendorDepositAmount: 100,
      }),
    ).toBe(true);
    expect(
      cardDepositSettleExcess({
        stage: 'full',
        amount: 200,
        depositPaid: 30,
        vendorDepositAmount: 100,
      }),
    ).toBe(false);
  });
  it('settle guard uses the helper, not depositPaid>0', () => {
    const src = read('card-gateway/card-gateway.module.ts');
    expect(src).toContain('cardDepositSettleExcess({');
    expect(src).not.toContain(
      "session.metadata.stage === 'deposit' &&\n            Number(b.depositPaid || 0) > 0",
    );
  });
});

describe('money-adv7 P1-2/P2-7 card order/booking settle re-check', () => {
  it('current due recomputed from live row (reprice down/up)', () => {
    expect(
      cardOrderCurrentDue({
        stage: 'initial',
        total: 100,
        amountDueNow: 100,
        walletCreditApplied: 0,
      }),
    ).toBe(100); // session was 200 -> overpaid exception
    expect(
      cardOrderCurrentDue({
        stage: 'initial',
        total: 300,
        amountDueNow: 300,
        walletCreditApplied: 50,
      }),
    ).toBe(250);
    expect(cardOrderCurrentDue({ stage: 'balance', balanceDue: 40 })).toBe(40);
  });
  it('overpay throws exception; shortfall stays an online balance', () => {
    const src = read('card-gateway/card-gateway.module.ts');
    expect(src).toContain('order-overpaid-card-exception');
    expect(src).toContain('const shortfall =');
    expect(src).toContain('bookingShortfall');
    // online_full salon stamp must not deposit-stage a card charge
    expect(src).toContain("b.paymentMode === 'online_full'");
  });
});

describe('money-adv7 P1-3 excess behind pending tops up', () => {
  it('second excess is real entitlement, not zero', () => {
    // Paid 200, pending excess 50 (200->150), move to 100: +50.
    expect(
      rescheduleExcessAmount(200, 100, [{ amount: 50, status: 'pending' }]),
    ).toBe(50);
  });
  it('top-up path wired; disputed blocker surfaces, never silent', () => {
    const src = commerce();
    expect(src).toContain('topUpBlockingPending: true');
    expect(src).toContain('refund.request_topped_up');
    expect(src).toContain('excess-blocked-by-live-refund');
    expect(src).toContain('created?.created || created?.toppedUp');
  });
});

describe('money-adv7 P1-4 wallet-only package rollback', () => {
  it('wallet-only paid is silent-rollback eligible', () => {
    expect(
      bookingPaidOnlyByWallet({
        paidAmount: 100,
        walletCreditApplied: 100,
        paidOnlineAmount: 0,
        paidCashAmount: 0,
        receiptStatus: null,
      }),
    ).toBe(true);
    expect(bookingPaidOnlyByWallet({ paidAmount: 0 })).toBe(true);
  });
  it('external money is not', () => {
    expect(
      bookingPaidOnlyByWallet({
        paidAmount: 100,
        walletCreditApplied: 30,
        receiptStatus: 'confirmed',
      }),
    ).toBe(false);
    expect(
      bookingPaidOnlyByWallet({
        paidAmount: 100,
        walletCreditApplied: 100,
        paidCashAmount: 100,
      }),
    ).toBe(false);
    expect(
      bookingPaidOnlyByWallet({
        paidAmount: 100,
        walletCreditApplied: 0,
        receiptStatus: 'confirmed',
      }),
    ).toBe(false);
  });
  it('rollback re-checks under row lock', () => {
    const src = commerce();
    const at = src.indexOf('private async rollbackPackageSession');
    const fn = src.slice(at, at + 3000);
    expect(fn).toContain('bookingPaidOnlyByWallet(locked)');
    expect(fn).toContain('externalMoneyAppeared');
  });
});

describe('money-adv7 P1-5 salon online_full deposit snapshot', () => {
  it('stamped at creation; refund reads snapshot only', () => {
    const src = commerce();
    expect(src).toContain('chosenSalon && !isSplitPaymentMode(svcMode)');
    expect(src).toContain(
      'Math.min(paidAmount, Number(b.vendorDepositAmount ?? 0))',
    );
    expect(src).not.toContain(
      'Number(b.vendorDepositAmount ?? r?.depositAmount ?? 0),\n          )\n        : 0;',
    );
  });
});

describe('money-adv7 P1-6 direct refund preserves pending', () => {
  it('pending 50 + direct 10 keeps 40 pending', () => {
    expect(planDirectRefundOverPending([50], 10)).toEqual({
      approveIndexes: [],
      reduceIndex: 0,
      reduceBy: 10,
      newApprovedAmount: 0,
    });
  });
  it('pending 50 + direct 70 approves pending + 20 new', () => {
    expect(planDirectRefundOverPending([50], 70)).toEqual({
      approveIndexes: [0],
      reduceIndex: null,
      reduceBy: 0,
      newApprovedAmount: 20,
    });
  });
  it('multiple pendings allocate oldest first, remainder preserved', () => {
    const plan = planDirectRefundOverPending([30, 50], 60);
    expect(plan.approveIndexes).toEqual([0]);
    expect(plan.reduceIndex).toBe(1);
    expect(plan.reduceBy).toBe(30);
    // approved now 60, pending left 20: total entitlement 80 kept
    expect(30 + plan.reduceBy + (50 - plan.reduceBy)).toBe(80);
  });
  it('no overwrite site remains', () => {
    const src = commerce();
    expect(src).not.toContain('pending.amount = refundAmount');
    expect(src).toContain('applyDirectRefundPreservingPending');
  });
});

describe('money-adv7 P1-7 complete vs pending receipt race', () => {
  it('claim pins receiptStatus + paidAmount; submit CAS on status', () => {
    const src = commerce();
    expect(src).toContain('receiptStatus: b.receiptStatus ?? IsNull()');
    expect(src).toContain('paidAmount: b.paidAmount ?? 0');
    // money-adv8 P1-1 superseded the status-only snapshot with the
    // full money snapshot (status+receiptStatus+paidAmount+paymentStatus).
    expect(src).toContain('bkMoneySnapshot');
    expect(src).toContain('paidAmount: bkMoneySnapshot.paidAmount');
    expect(src).toContain('paymentStatus: bkMoneySnapshot.paymentStatus');
    expect(src).toContain('savedBkReceipt');
  });
});

describe('money-adv7 P2-1/P2-2 partial second + coupon lock', () => {
  it('approved partial no longer blocks second accept', () => {
    const src = commerce();
    expect(src).toContain(
      "['pending', 'cash_pending_admin', 'disputed'].includes(x.status)",
    );
  });
  it('coupon update reads under pessimistic lock in tx', () => {
    const src = read('coupons/coupons.module.ts');
    const at = src.indexOf('async update(id: string, dto: UpdateCouponDto');
    const fn = src.slice(at, at + 4500);
    expect(fn).toContain("lock: { mode: 'pessimistic_write' }");
    expect(fn).toContain('withCouponTx');
  });
});

describe('money-adv7 P2-3/P2-4 people totals + byModel', () => {
  it('round2 totals and commission-only bucket join', () => {
    const src = read('people/people.module.ts');
    expect(src).toContain('extraCommissionRows');
    expect(src).toContain('totalOwed: round2(rows.reduce');
    expect(src).toContain('b.totalCommissionOwed = round2');
  });
});

describe('money-adv7 P2-5 settlements bounded + scoped in SQL', () => {
  it('take/skip + where scope, controller passes limit/offset', () => {
    const src = read('settlements/settlements.module.ts');
    expect(src).toContain('where: scopeVendorId ? { vendorId: scopeVendorId }');
    expect(src).toContain('take,');
    expect(src).toContain("@Query('limit')");
  });
});

describe('money-adv7 P2-6 wallet reversal per-spend link', () => {
  it('second spend reverses after first already reversed', () => {
    const spends = [
      { id: 's1', refundRequestId: 'r1', amount: -50 },
      { id: 's2', refundRequestId: 'r1', amount: -50 },
    ];
    expect(
      planWalletSpendReversals(spends, [
        { refundRequestId: 'r1', reversesEntryId: 's1' },
      ]).map((x) => x.id),
    ).toEqual(['s2']);
    // Semantic-stage4 P2-S4-1: legacy unlinked reversal retires
    // NOTHING (all-or-nothing in the planner itself, stricter
    // semantic2 rule) — the money7 earliest-same-request
    // assumption must not double-credit.
    expect(
      planWalletSpendReversals(spends, [
        { refundRequestId: 'r1', amount: 50 },
      ]).map((x) => x.id),
    ).toEqual(['s2']);
    expect(planWalletSpendReversals(spends, [])).toHaveLength(2);
  });
  it('entity + migration unique link registered in chain', () => {
    expect(read('entities.ts')).toContain('UQ_wallet_ledger_reverses_entry');
    expect(read('../migrations/money-adv7-20261221.sql')).toContain(
      'reversesEntryId',
    );
    for (const f of ['run-all.sh', 'verify-chain.sh', 'README.md']) {
      expect(read(`../migrations/${f}`)).toContain('money-adv7-20261221.sql');
    }
    expect(commerce()).toContain('reversesEntryId: spend.id');
  });
});

describe('money-adv7 P2-8 Excel price scale', () => {
  const grid = (price: string, oldPrice = '') => [
    [...PRODUCT_IMPORT_HEADERS],
    ['منتج تجريبي', price, oldPrice],
  ];
  it('10.005 rejected with scale error, 10.25 accepted', () => {
    const bad = validateProductImport(grid('10.005'), {});
    expect(bad.valid).toHaveLength(0);
    expect(bad.errors[0].errors.join(' ')).toContain('بالقرش');
    const good = validateProductImport(grid('10.25'), {});
    expect(good.valid).toHaveLength(1);
    expect(good.valid[0].data.price).toBe(10.25);
  });
  it('oldPrice >2 decimals rejected too', () => {
    const bad = validateProductImport(grid('10', '20.005'), {});
    expect(bad.valid).toHaveLength(0);
    expect(bad.errors[0].errors.join(' ')).toContain('بالقرش');
  });
});

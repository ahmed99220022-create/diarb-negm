// Money-adv8 (2026-12-22) — fixes for the independent adv8 money
// audit: P1-1..P1-5 + P2-1..P2-7 on the stage4 union
// (money7 32a29b38 + depths 2ebd1778). Pure helpers are exercised
// directly; wiring is pinned by source assertions; the CAS race is
// simulated synthetically (two replicas, one collects first).
import * as fs from 'fs';
import * as path from 'path';
import { planWalletSpendReversalAmounts } from './commerce/commerce.module';
import {
  cardBookingCheckoutPlan,
  cardSettleReceiptAmount,
} from './card-gateway/card-gateway.module';
import { byModelBreakdownRows } from './people/people.module';
import {
  checkWalletReversalSchema,
  assertWalletReversalSchemaForBoot,
} from './wallet-reversal-schema-guard';

const read = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');
const commerce = () => read('commerce/commerce.module.ts');

describe('money-adv8 P1-1 receipt-submit CAS pins money state', () => {
  it('booking CAS criteria = status+receiptStatus+paidAmount+paymentStatus', () => {
    const src = commerce();
    expect(src).toContain('const bkMoneySnapshot = {');
    expect(src).toContain('paidAmount: bkMoneySnapshot.paidAmount');
    expect(src).toContain('paymentStatus: bkMoneySnapshot.paymentStatus');
    expect(src).toContain(
      'bkMoneySnapshot.receiptStatus ?? (IsNull() as never)',
    );
    // the old status-only claim is gone
    expect(src).not.toContain('const bkStatusSnapshot');
  });
  it('order submit is CAS too, never a full save (union twin)', () => {
    const src = commerce();
    expect(src).toContain('const oMoneySnapshot = {');
    expect(src).toContain('balanceDue: oMoneySnapshot.balanceDue');
    expect(src).toContain('if (!oClaim.affected)');
  });
  it('synthetic race: remainder collected on replica B kills replica A submit', () => {
    // Model the CAS predicate exactly as pinned in source.
    type Row = {
      status: string;
      receiptStatus: string | null;
      paidAmount: number;
      paymentStatus: string;
    };
    const cas = (row: Row, snap: Row) =>
      row.status === snap.status &&
      row.receiptStatus === snap.receiptStatus &&
      row.paidAmount === snap.paidAmount &&
      row.paymentStatus === snap.paymentStatus;
    const readByA: Row = {
      status: 'confirmed',
      receiptStatus: null,
      paidAmount: 50,
      paymentStatus: 'partially_paid',
    };
    // Replica B collects the remainder: status unchanged.
    const afterB: Row = {
      status: 'confirmed',
      receiptStatus: 'confirmed',
      paidAmount: 200,
      paymentStatus: 'paid',
    };
    expect(cas(afterB, readByA)).toBe(false); // A loses, receipt removed
    expect(cas({ ...readByA }, readByA)).toBe(true); // no race: A lands
    // status-only CAS (the adv8 bug) would have let A through:
    expect(afterB.status === readByA.status).toBe(true);
  });
});

describe('money-adv8 P1-2 card deposit underpay reopens deposit stage', () => {
  it('incomplete deposit = deposit stage for the remainder only', () => {
    // total 200, deposit 100, card settled 60 of it.
    expect(
      cardBookingCheckoutPlan({
        totalPrice: 200,
        paidAmount: 60,
        paymentStatus: 'partially_paid',
        paymentMode: 'split_online',
        vendorDepositAmount: 100,
        depositPaid: 60,
      }),
    ).toEqual({ stage: 'deposit', dueEgp: 40 });
  });
  it('complete deposit = balance stage; unpaid = deposit/full', () => {
    expect(
      cardBookingCheckoutPlan({
        totalPrice: 200,
        paidAmount: 100,
        paymentStatus: 'partially_paid',
        paymentMode: 'split_cash',
        vendorDepositAmount: 100,
        depositPaid: 100,
      }),
    ).toEqual({ stage: 'balance', dueEgp: 100 });
    expect(
      cardBookingCheckoutPlan({
        totalPrice: 200,
        paidAmount: 0,
        paymentStatus: 'awaiting_payment_confirmation',
        paymentMode: 'split_online',
        vendorDepositAmount: 100,
        depositPaid: 0,
      }),
    ).toEqual({ stage: 'deposit', dueEgp: 100 });
    // online_full stamp never becomes a deposit stage
    expect(
      cardBookingCheckoutPlan({
        totalPrice: 200,
        paidAmount: 0,
        paymentStatus: 'awaiting_payment_confirmation',
        paymentMode: 'online_full',
        vendorDepositAmount: 100,
        depositPaid: 0,
      }),
    ).toEqual({ stage: 'full', dueEgp: 200 });
  });
  it('resolveDue uses the plan; deposit stage not refused for cash balance', () => {
    const src = read('card-gateway/card-gateway.module.ts');
    expect(src).toContain('const plan = cardBookingCheckoutPlan(b);');
    expect(src).toContain(
      "if (plan.stage === 'balance' && b.balanceMethod !== 'online')",
    );
  });
});

describe('money-adv8 P1-3 migration order guard', () => {
  it('probe reports missing column/index; prod boot fails closed', async () => {
    const missing = await checkWalletReversalSchema(() =>
      Promise.resolve([
        { table_exists: true, column_exists: false, index_exists: false },
      ]),
    );
    expect(missing.ok).toBe(false);
    expect(missing.missing).toHaveLength(2);
    expect(() =>
      assertWalletReversalSchemaForBoot(missing, {
        NODE_ENV: 'production',
      }),
    ).toThrow(/migration chain/);
    // local dev: log-only, no throw
    expect(() => assertWalletReversalSchemaForBoot(missing, {})).not.toThrow();
    const ok = await checkWalletReversalSchema(() =>
      Promise.resolve([
        { table_exists: true, column_exists: true, index_exists: true },
      ]),
    );
    expect(ok.ok).toBe(true);
    expect(() =>
      assertWalletReversalSchemaForBoot(ok, { NODE_ENV: 'production' }),
    ).not.toThrow();
  });
  it('wired into boot + documented as binding launch order', () => {
    expect(read('main.ts')).toContain('assertWalletReversalSchemaForBoot');
    const readme = read('../migrations/README.md');
    expect(readme).toContain('Binding launch order');
    expect(readme).toContain('money-adv7-20261221.sql');
  });
});

describe('money-adv8 P1-4 byModel one semantics + invariant', () => {
  const rows = [
    {
      vendorId: 'sub1',
      revenueModel: 'subscription',
      amountMonthly: 100,
      owedAmount: 100,
      commissionOwed: 0,
      commissionPaid: 0,
    },
    // commission-only debtor, counted in rows by both callers
    {
      vendorId: 'comm1',
      revenueModel: 'commission',
      amountMonthly: 0,
      owedAmount: 0,
      commissionOwed: 70,
      commissionPaid: 10,
    },
  ];
  const extra = [
    ...rows, // dedupe: must not double-count
    {
      vendorId: 'paid1',
      revenueModel: 'both',
      commissionOwed: 5,
      commissionPaid: 30,
    },
  ];
  it('buckets sum to total; no vendor counted twice', () => {
    const byModel = byModelBreakdownRows(rows, extra);
    const bucketSum = Object.values(byModel).reduce(
      (a, b) => a + b.totalCommissionOwed,
      0,
    );
    expect(bucketSum).toBe(75); // 70 + 5, comm1 once
    expect(byModel.commission.vendorCount).toBe(1);
    expect(byModel.commission.totalCommissionOwed).toBe(70);
    expect(byModel.both.vendorCount).toBe(0); // extra: commission only
    expect(byModel.both.totalCommissionPaid).toBe(30);
  });
  it('both call sites derive totalCommissionOwed from buckets', () => {
    const src = read('people/people.module.ts');
    expect(src).toContain('duesOut.totalCommissionOwed = round2(');
    expect(src).toContain('scopedAllRows');
    expect(src).not.toContain(
      'byModel: this.byModelBreakdown([\n        ...rows,\n        ...this.commissionDebtors(allRows, rows),\n      ])',
    );
  });
});

describe('money-adv8 P1-5 people summaries bounded + SQL aggregation', () => {
  it('chunked batch + wallet sums aggregated in SQL', () => {
    const src = read('people/people.module.ts');
    expect(src).toContain('const CHUNK = 100;');
    expect(src).toContain('GROUP BY "refundRequestId"');
    expect(src).toContain('SUM(amount) AS amount');
  });
});

describe('money-adv8 P2-1 settlements frontend paging', () => {
  it('pages through all settlements with explicit truncation flag', () => {
    const html = read('../../frontend/index.html');
    expect(html).toContain("apiGet('/settlements?limit=' + PAGE");
    expect(html).toContain('__w35SettlementsTruncated');
    expect(html).not.toContain("return apiGet('/settlements').then");
  });
});

describe('money-adv8 P2-2 legacy reversal amount-aware plan', () => {
  it('partial legacy reversal leaves only the remainder', () => {
    const spends = [
      { id: 's1', refundRequestId: 'r1', amount: -100 },
      { id: 's2', refundRequestId: 'r1', amount: -50 },
    ];
    // legacy reversed 30 of s1: remainder 70 + s2 full 50
    expect(
      planWalletSpendReversalAmounts(spends, [
        { refundRequestId: 'r1', amount: 30 },
      ]),
    ).toEqual([
      { spend: spends[0], amount: 70 },
      { spend: spends[1], amount: 50 },
    ]);
    // legacy covered s1 fully + 20 of s2
    expect(
      planWalletSpendReversalAmounts(spends, [
        { refundRequestId: 'r1', amount: 120 },
      ]),
    ).toEqual([{ spend: spends[1], amount: 30 }]);
    // legacy >= spends: nothing (never double-credit)
    expect(
      planWalletSpendReversalAmounts(spends, [
        { refundRequestId: 'r1', amount: 999 },
      ]),
    ).toEqual([]);
    // linked retires exactly its spend
    expect(
      planWalletSpendReversalAmounts(spends, [
        { refundRequestId: 'r1', reversesEntryId: 's1', amount: 100 },
      ]),
    ).toEqual([{ spend: spends[1], amount: 50 }]);
  });
  it('all-or-nothing runtime guard is gone', () => {
    expect(commerce()).not.toContain(
      'if (already.some((r) => !r.reversesEntryId)) return 0;',
    );
    expect(commerce()).toContain(
      'planWalletSpendReversalAmounts(allSpends, already)',
    );
  });
});

describe('money-adv8 P2-3 top-up autoApprove honesty', () => {
  it('approved excess never tops onto a customer pending', () => {
    const src = commerce();
    expect(src).toContain("input.forceStatus !== 'approved'");
    expect(src).toContain(
      "autoApprove && created.request.status === 'approved'",
    );
  });
});

describe('money-adv8 P2-4 presenter depositAmount full modes', () => {
  it('online_full/cash_full display 0 (halls keep staging)', () => {
    const src = commerce();
    expect(src).toContain("r?.type !== 'hall'");
    expect(src).toContain("(mode === 'online_full' || mode === 'cash_full')");
  });
});

describe('money-adv8 P2-5 coupon checks inside tx', () => {
  it('scope/freeze/reassign read on the tx manager', () => {
    const src = read('coupons/coupons.module.ts');
    expect(src).toContain('assertOwnerOrGrantedForVendor(em ?? this.ds');
    expect(src).toContain(
      'await this.assertCouponScope(user, c.vendorId, tx);',
    );
    expect(src).toContain('await this.assertCouponReassign(user, tx);');
    expect(src).toContain(
      'await this.assertCouponVendorNotFrozen(user, vendorId, tx);',
    );
  });
});

describe('money-adv8 P2-6 receiptAmount cumulative', () => {
  it('balance leg adds to confirmed deposit leg, capped at total', () => {
    expect(
      cardSettleReceiptAmount({
        previousReceiptAmount: 100,
        previousReceiptStatus: 'confirmed',
        amount: 100,
        capTotal: 200,
      }),
    ).toBe(200);
    expect(
      cardSettleReceiptAmount({
        previousReceiptAmount: 100,
        previousReceiptStatus: 'pending',
        amount: 100,
        capTotal: 200,
      }),
    ).toBe(100);
    expect(
      cardSettleReceiptAmount({
        previousReceiptAmount: 180,
        previousReceiptStatus: 'confirmed',
        amount: 100,
        capTotal: 200,
      }),
    ).toBe(200);
  });
});

describe('money-adv8 P2-7 mutation presenter viewer = actor', () => {
  it('receipt confirm/reject present for vendor/owner, not customer', () => {
    const src = commerce();
    expect(src).toContain('private actorViewer(');
    const uses = src.match(/this\.actorViewer\(actorKind\)/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(6);
  });
});

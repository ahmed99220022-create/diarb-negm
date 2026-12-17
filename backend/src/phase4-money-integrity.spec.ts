// Phase4 money-integrity track (2026-12-14, base 872c6a3) —
// regression pins for the defects fixed in this track:
// 1) Refund payout proof accepted any free-text method («fawry»)
//    and, with no method at all, skipped receipt-number dedup —
//    one transfer receipt could settle two refunds.
// 2) Cash-payout proof stored no photo hash: one cash photo could
//    settle many refunds on admin approval.
// 3) Commission cash-paid (raw body, no DTO) accepted sub-piastre
//    amounts: 0.001 wrote a 0.00 ledger «payment»; 10.005 split
//    ledger/audit/statement three ways.
// 4) Direct admin refund of a partially-paid booking (hall
//    deposit collected) was blocked by a paid-only gate, and a
//    partial refund would have flipped it to fully 'paid'.
// 5) byProduct report allocation used float netFactor — replaced
//    by exact-piastre largest-remainder allocation.
import * as fs from 'fs';
import * as path from 'path';
import {
  CommerceService,
  resolveRefundPayoutMethod,
} from './commerce/commerce.module';
import { allocateProductAmounts } from './finance/finance-buckets';
import type { AuthedUser } from './common';
import { PeopleService } from './people/people.module';

const UUID = '11111111-1111-4111-8111-111111111111';

describe('Phase4 money 1 — refund payout method resolution', () => {
  it('pinned original method wins and must match', () => {
    expect(resolveRefundPayoutMethod('instapay', undefined)).toEqual({
      method: 'instapay',
    });
    expect(resolveRefundPayoutMethod('instapay', 'instapay')).toEqual({
      method: 'instapay',
    });
    expect(
      'error' in resolveRefundPayoutMethod('instapay', 'vodafone_cash'),
    ).toBe(true);
  });
  it('unpinned: only wallet/InstaPay/bank direct methods, method required', () => {
    for (const m of [
      'vodafone_cash',
      'etisalat_cash',
      'orange_cash',
      'instapay',
      'bank_transfer',
    ]) {
      expect(resolveRefundPayoutMethod(null, m)).toEqual({ method: m });
    }
    // Fawry / card / cash / free text are never a transfer-proof method.
    for (const m of [
      'fawry',
      'card',
      'cash',
      'cash_on_delivery',
      'bitcoin',
      '',
    ]) {
      expect('error' in resolveRefundPayoutMethod(null, m)).toBe(true);
    }
    // No method at all used to skip receipt dedup entirely.
    expect('error' in resolveRefundPayoutMethod(null, undefined)).toBe(true);
    expect('error' in resolveRefundPayoutMethod(null, null)).toBe(true);
  });
  it('submitPayoutProof + submitCashProof dedup inside the transaction (wiring pin)', () => {
    const src = fs.readFileSync(
      path.join(__dirname, 'commerce', 'commerce.module.ts'),
      'utf-8',
    );
    expect(src).toMatch(
      /resolveRefundPayoutMethod\(\s*r\.originalMethod,\s*dto\.payoutMethod,?\s*\)/,
    );
    expect(src).toContain('refund-payout-receipt:${method}:${norm}');
    expect(src).toContain('refund-proof-photo:${photoSha}');
    // Cash proof stores the hash and reject clears it for resubmission.
    expect(src).toContain('fresh.proofImageSha = photoSha;');
    expect(src).toMatch(/proofImageSha: null,\s*cashHold: false/);
  });
});

describe('Phase4 money 5 — exact piastre product allocation', () => {
  it('sums to the order total to the piastre under a coupon discount', () => {
    const alloc = allocateProductAmounts([33.33, 33.33, 33.34], 90);
    expect(alloc.reduce((a, b) => a + b, 0)).toBeCloseTo(90, 10);
    expect(alloc).toEqual([30, 30, 30]);
  });
  it('largest remainder, deterministic ties', () => {
    // 0.02 over three equal 0.01 items: first two get the piastres.
    expect(allocateProductAmounts([0.01, 0.01, 0.01], 0.02)).toEqual([
      0.01, 0.01, 0,
    ]);
    expect(allocateProductAmounts([10.05, 10.05], 20.1)).toEqual([
      10.05, 10.05,
    ]);
  });
  it('legacy total above item sum caps at the item sum; zero/negative safe', () => {
    expect(allocateProductAmounts([50, 50], 115)).toEqual([50, 50]); // fee in total
    expect(allocateProductAmounts([50, 50], 0)).toEqual([0, 0]);
    expect(allocateProductAmounts([], 100)).toEqual([]);
    expect(allocateProductAmounts([0, 0], 100)).toEqual([0, 0]);
  });
  it('never drifts a piastre over random synthetic orders', () => {
    let seed = 42;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let n = 0; n < 500; n++) {
      const items = Array.from(
        { length: 1 + Math.floor(rnd() * 8) },
        () => Math.floor(rnd() * 100000) / 100,
      );
      const sum = items.reduce((a, b) => a + b, 0);
      const total = Math.floor(rnd() * sum * 100) / 100;
      const alloc = allocateProductAmounts(items, total);
      const allocP = alloc.reduce((a, b) => a + Math.round(b * 100), 0);
      expect(allocP).toBe(
        Math.min(Math.round(total * 100), Math.round(sum * 100)),
      );
    }
  });
});

describe('Phase4 money 3 — commission cash-paid piastre-exact amount', () => {
  interface SvcStub {
    assertOwner: () => Promise<undefined>;
    vendors: {
      findOne: () => Promise<{
        id: string;
        commissionPercent: number;
        revenueModel: string;
      }>;
    };
    priorIdempotentAudit?: () => Promise<null>;
    subscriptionSummary?: () => Promise<{ commissionOwed: number }>;
    markCommissionCashPaidLocked: (
      vendorId: string,
      admin: AuthedUser,
      amount: number,
      method: string,
    ) => Promise<unknown>;
  }
  const OWNER: AuthedUser = {
    id: 'owner',
    sub: 'owner',
    phone: null,
    role: 'admin',
  };
  function svc(): SvcStub {
    const s = Object.create(PeopleService.prototype) as SvcStub;
    s.assertOwner = (): Promise<undefined> => Promise.resolve(undefined);
    s.vendors = {
      findOne: () =>
        Promise.resolve({
          id: UUID,
          commissionPercent: 10,
          revenueModel: 'commission',
        }),
    };
    return s;
  }
  it.each([0.001, 10.005, 0, -5, NaN, 100000000])(
    'rejects %s before any ledger write',
    async (amount) => {
      await expect(
        svc().markCommissionCashPaidLocked(UUID, OWNER, amount, 'cash'),
      ).rejects.toThrow(/المبلغ/);
    },
  );
  it('a piastre-exact amount passes validation (fails later on owed cap, not amount)', async () => {
    const s = svc();
    s.priorIdempotentAudit = (): Promise<null> => Promise.resolve(null);
    s.subscriptionSummary = () => Promise.resolve({ commissionOwed: 5 });
    await expect(
      s.markCommissionCashPaidLocked(UUID, OWNER, 10.1, 'cash'),
    ).rejects.toThrow(/أكبر من العمولة المستحقة/);
  });
});

describe('Phase4 money 4 — direct refund of partially-paid booking', () => {
  it('gate allows partially_paid and partial refund preserves collection state (wiring pin)', () => {
    const src = fs.readFileSync(
      path.join(__dirname, 'commerce', 'commerce.module.ts'),
      'utf-8',
    );
    expect(src).toMatch(
      /b\.paymentStatus !== 'paid' &&\s*b\.paymentStatus !== 'partially_paid'/,
    );
    expect(src).toContain('fresh.paymentStatus = collectedPaymentStatus;');
  });
  it('CommerceService still loads (no import cycle from the new helper)', () => {
    expect(typeof CommerceService).toBe('function');
  });
});

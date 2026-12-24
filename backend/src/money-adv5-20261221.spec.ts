import * as fs from 'fs';
import * as path from 'path';
import {
  partialAcceptReprice,
  rescheduleExcessAmount,
} from './commerce/commerce.module';
import { cashToCollectForOrders } from './delivery-math';
import { platformHeldAmount } from './settlements/settlements.module';

const read = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');

describe('money-adv5 P1-5 reschedule excess is net of prior refunds', () => {
  it('move cycle cannot manufacture a refund', () => {
    // 200 paid, moved to 150 (50 refunded), paid 50 more (250),
    // moved back to 150: excess is 50, not the gross 100.
    expect(
      rescheduleExcessAmount(250, 150, [
        { amount: 50, status: 'settled_wallet' },
      ]),
    ).toBe(50);
    expect(rescheduleExcessAmount(200, 150, [])).toBe(50);
    expect(
      rescheduleExcessAmount(200, 150, [{ amount: 50, status: 'pending' }]),
    ).toBe(0);
    // rejected refunds do not consume the excess
    expect(
      rescheduleExcessAmount(200, 150, [{ amount: 50, status: 'rejected' }]),
    ).toBe(50);
  });
});

describe('money-adv5 P2-4 partial accept coupon floor', () => {
  it('basket below minSubtotal loses the discount', () => {
    const r = partialAcceptReprice(
      {
        subtotal: 200,
        total: 160,
        discount: 40,
        couponType: 'pct',
        couponValue: 20,
        couponMinSubtotal: 150,
      },
      80,
    );
    expect(r.newSubtotal).toBe(120);
    expect(r.newDiscount).toBe(0);
    expect(r.newTotal).toBe(120);
  });
  it('basket at/above floor keeps repriced discount', () => {
    const r = partialAcceptReprice(
      {
        subtotal: 200,
        total: 160,
        discount: 40,
        couponType: 'pct',
        couponValue: 20,
        couponMinSubtotal: 150,
      },
      40,
    );
    expect(r.newDiscount).toBe(32);
    expect(r.newTotal).toBe(128);
  });
});

describe('money-adv5 P2-6/P2-8 group cash', () => {
  it('excludes cancelled/refunded/receipt-submitted, nets wallet', () => {
    expect(
      cashToCollectForOrders(
        [
          { total: 100, status: 'cancelled', paymentStatus: 'pending_cod' },
          { total: 100, status: 'new', paymentStatus: 'refunded' },
          {
            total: 100,
            status: 'awaiting_payment_confirmation',
            paymentStatus: 'receipt_submitted',
          },
          {
            total: 100,
            status: 'new',
            paymentStatus: 'pending_cod',
            walletCreditApplied: 30,
          },
        ],
        15,
      ),
    ).toBe(70 + 15);
  });
});

describe('money-adv5 P1-2 platform held excludes booking wallet', () => {
  it('wallet-covered booking holds nothing for the platform', () => {
    expect(
      platformHeldAmount({
        paid: 200,
        paidOnline: 200,
        walletCreditApplied: 200,
        settledCardMinor: null,
      }),
    ).toBe(0);
  });
});

describe('money-adv5 source pins', () => {
  const commerce = read('commerce/commerce.module.ts');
  it('P1-1 expiry + manual cancel reverse booking wallet spend', () => {
    expect(commerce).toContain('reverseBookingWalletSpend');
    expect(commerce).toContain('"walletCreditApplied", date,');
    expect(commerce).toContain('const reverseWallet =');
  });
  it('P1-5/P2-5 excess helper nets prior refunds and audits failure', () => {
    expect(commerce).toContain('refundBookingExcess');
    expect(commerce).toContain('booking.excess_refund_failed');
    expect(commerce).not.toContain(
      "ruleLabelAr: 'فرق سعر إعادة الجدولة',\n          deliveryFeeIncluded: false,\n          hoursUntilAppointment: null,\n        },\n        reason: 'فرق سعر بعد إعادة جدولة الحجز',\n        actorId,\n        autoApprove: true,\n        markRefunded: false,\n        allowAdditionalRefund: true,\n      }).catch(() => undefined);",
    );
  });
  it('P2-8 table depositPaid starts at zero', () => {
    expect(commerce).not.toContain(
      "depositPaid: r.type === 'table' ? Number(r.depositAmount) : 0",
    );
  });
  it('P1-2 settlements pass walletCreditApplied for bookings', () => {
    const s = read('settlements/settlements.module.ts');
    expect(
      s.match(/walletCreditApplied: Number\(/g)?.length,
    ).toBeGreaterThanOrEqual(2);
  });
  it('P1-3 card deposit due nets depositPaid, cumulative on settle', () => {
    const c = read('card-gateway/card-gateway.module.ts');
    expect(c).toContain(
      'Number(b.vendorDepositAmount ?? 0) - Number(b.depositPaid ?? 0)',
    );
    expect(c).not.toContain('b.depositPaid = amount;');
  });
  it('P1-4 fixed coupon zeroing guard', () => {
    const c = read('coupons/coupons.module.ts');
    expect(c).toContain("type === 'fixed' && user && user.role !== 'admin'");
    expect(c).toContain('floor > value');
  });
  it('P2-1 usage counts by coupon identity; capped delete blocked', () => {
    const c = read('coupons/coupons.module.ts');
    expect(c).toContain('"couponId" = $1');
    expect(c).toContain('عطّله بدل الحذف');
  });
  it('P2-3 subscription window has no +1 (exclusive periodEnd)', () => {
    const p = read('people/people.module.ts');
    const at = p.indexOf('Money-adv5 P2-3');
    expect(at).toBeGreaterThan(0);
    expect(p.slice(at, at + 600)).not.toContain(') + 1,');
  });
  it('P2-7 vendor delete blocked by settlement debt, preview counts it', () => {
    const c = read('catalog/catalog.module.ts');
    expect(c).toContain('settlementsDebt');
    expect(c).toContain('دين تسوية مفتوح');
  });
  it('migration registered in chain + verify + README', () => {
    const mig = fs.readFileSync(
      path.join(__dirname, '../migrations/money-adv5-20261221.sql'),
      'utf8',
    );
    expect(mig).toContain('"couponId"');
    for (const f of ['run-all.sh', 'verify-chain.sh', 'README.md']) {
      expect(
        fs.readFileSync(path.join(__dirname, '../migrations', f), 'utf8'),
      ).toContain('money-adv5-20261221.sql');
    }
  });
});

// Wallet-extra adversarial fixes (2026-12-21): 5 P1 + 7 P2.
// Pure-function pins + source pins for the DB-bound guards.
import * as fs from 'fs';
import * as path from 'path';
import { cairoEndOfDayUtc } from './coupons/coupons.module';
import { partialAcceptReprice } from './commerce/commerce.module';
import { redeemEntry } from './points-ledger';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const coupons = read('coupons/coupons.module.ts');
const commerce = read('commerce/commerce.module.ts');
const admin = read('admin/admin.module.ts');
const catalog = read('catalog/catalog.module.ts');
const finance = read('finance/finance.module.ts');
const entities = read('entities.ts');
const mig = fs.readFileSync(
  path.join(__dirname, '../migrations/wallet-extra-coupons-points-booking.sql'),
  'utf8',
);
const runAll = fs.readFileSync(
  path.join(__dirname, '../migrations/run-all.sh'),
  'utf8',
);
const fe = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('wallet-extra P1-4 partial accept re-prices the coupon', () => {
  it('pct: 100 basket, 50% coupon, remove 40 -> total 30, reduction 20', () => {
    const r = partialAcceptReprice(
      {
        subtotal: 100,
        total: 50,
        discount: 50,
        couponType: 'pct',
        couponValue: 50,
      },
      40,
    );
    expect(r).toEqual({
      removedValue: 40,
      newSubtotal: 60,
      newDiscount: 30,
      newTotal: 30,
      totalReduction: 20,
    });
  });
  it('fixed: 100 basket, 50 fixed, remove 40 -> total 10, reduction 40', () => {
    const r = partialAcceptReprice(
      {
        subtotal: 100,
        total: 50,
        discount: 50,
        couponType: 'fixed',
        couponValue: 50,
      },
      40,
    );
    expect(r.newTotal).toBe(10);
    expect(r.totalReduction).toBe(40);
  });
  it('no coupon / legacy snapshot-less discount scales proportionally', () => {
    expect(
      partialAcceptReprice({ subtotal: 100, total: 100, discount: 0 }, 40)
        .totalReduction,
    ).toBe(40);
    const legacy = partialAcceptReprice(
      { subtotal: 100, total: 50, discount: 50 },
      40,
    );
    expect(legacy.newTotal).toBe(30);
    expect(legacy.totalReduction).toBe(20);
  });
  it('removing everything zeroes total and discount', () => {
    const r = partialAcceptReprice(
      {
        subtotal: 100,
        total: 50,
        discount: 50,
        couponType: 'pct',
        couponValue: 50,
      },
      100,
    );
    expect(r.newTotal).toBe(0);
    expect(r.newDiscount).toBe(0);
    expect(r.totalReduction).toBe(50);
  });
});

describe('wallet-extra P2-7 points redeem + coupon expiry', () => {
  const cfg = { visible: true, redeemMin: 100, redeemRate: 5 };
  it('redeem deducts only whole hundreds (199 -> -100, 99 stay)', () => {
    expect(redeemEntry(199, 199, cfg)).toEqual({ points: -100, egp: 5 });
    expect(redeemEntry(500, 300, cfg)).toEqual({ points: -300, egp: 15 });
    // Subs-wallet adv5: min is a threshold on want — want=150
    // meets min=150, deducts the whole 100, 50 stays in balance.
    expect(redeemEntry(150, 150, { ...cfg, redeemMin: 150 })).toEqual({
      points: -100,
      egp: 5,
    });
  });
  it('date-only expiry is end of Cairo day (winter UTC+2, summer UTC+3)', () => {
    expect(cairoEndOfDayUtc('2026-12-31')?.toISOString()).toBe(
      '2026-12-31T21:59:59.000Z',
    );
    expect(cairoEndOfDayUtc('2026-07-15')?.toISOString()).toBe(
      '2026-07-15T20:59:59.000Z',
    );
    expect(cairoEndOfDayUtc('31-12-2026')).toBeNull();
  });
  it('points idempotency is per user in entity + migration', () => {
    expect(entities).toContain(
      "@Unique('UQ_points_ledger_user_idempotency', ['userId', 'idempotencyKey'])",
    );
    expect(mig).toContain('UQ_points_ledger_user_idempotency');
    expect(mig).toContain('DROP CONSTRAINT');
  });
  it('loyalty config caps are sane and visible=true is refused', () => {
    expect(admin).toContain('earnPer100: 1000');
    expect(admin).toContain('o.visible === true');
    expect(admin).toContain('برنامج النقاط مقفل ومخفي');
  });
});

describe('wallet-extra P1-1/P1-2/P1-3/P2-1/P2-2 coupons', () => {
  it('public list never heals/writes and hides vendor coupons', () => {
    const list = coupons.slice(
      coupons.indexOf('async listActive()'),
      coupons.indexOf('async listAll'),
    );
    expect(list).not.toContain('healCouponsSeed');
    expect(list).toContain('!c.vendorId');
  });
  it('seed is tombstoned; DIARB10 seeded first-order once-per-customer', () => {
    expect(coupons).toContain('coupons_seed_diarb10_v1');
    expect(coupons).toContain('firstOrderOnly: true');
    expect(coupons).toContain('maxUsesPerUser: 1');
    expect(mig).toContain('coupons_seed_diarb10_v1');
    expect(mig).toContain('"firstOrderOnly" = true');
  });
  it('caps enforced in resolveForOrder (max/per-user/min/first-order, strict scope)', () => {
    expect(coupons).toContain('c.maxUses');
    expect(coupons).toContain('c.maxUsesPerUser');
    expect(coupons).toContain('c.minSubtotal');
    expect(coupons).toContain('c.firstOrderOnly');
    expect(coupons).toContain('c.vendorId !== vendorId');
    expect(entities).toContain('maxUsesPerUser');
  });
  it('update writes a before/after audit row; 100% is owner-only', () => {
    expect(coupons).toContain("action: 'coupon.updated'");
    expect(coupons).toContain('details: { before, after:');
    expect(coupons).toContain("value >= 100 && user && user.role !== 'admin'");
  });
  it('frontend validates per vendor and sends coupon to its vendor only', () => {
    expect(fe).toContain('cartCouponTargetBiz');
    expect(fe).toContain('bid===cartCouponTargetBiz()');
    expect(fe).toContain('&vendorId=');
  });
});

describe('wallet-extra P1-5 points stay OFF hidden owner-only', () => {
  it('frontend visibility is hard-off and referral is once-only guarded', () => {
    const vis = fe.slice(
      fe.indexOf('function loyaltyVisibleForCustomer()'),
      fe.indexOf('function loyaltyVisibleForCustomer()') + 500,
    );
    expect(vis).toContain('return false;');
    expect(fe).toContain('if(S.referralUsed){ toast(');
    expect(fe).toContain('__L.visible = false;');
  });
});

describe('wallet-extra P2-3/P2-4/P2-5/P2-6 wallet', () => {
  it('vendor delete blocks on disputed refunds / wallet balances, deletes coupons', () => {
    // 2026-12-22: 'approved' alone (balance spent to zero) no
    // longer blocks forever; the balance arm still does.
    expect(catalog).toContain("status: In(['disputed'])");
    expect(admin).toContain("status: In(['disputed'])");
    expect(catalog).toContain('DELETE FROM coupons WHERE');
    expect(admin).toContain('vendorWalletRows');
  });
  it('user delete wallet guard is per-vendor absolute, never netted', () => {
    expect(admin).toContain('SUM(ABS(bal))');
    expect(admin).not.toContain(
      `'SELECT COALESCE(SUM(amount),0) AS bal FROM wallet_ledger WHERE "userId" = $1'`,
    );
  });
  it('wallet spends on bookings (both paths) with bookingId ledger link', () => {
    expect(commerce).toContain('applyWalletToBookingTx');
    expect(
      commerce.match(/applyWalletToBookingTx\(tx/g)?.length,
    ).toBeGreaterThanOrEqual(2);
    expect(entities).toContain('walletCreditApplied!: number;');
    expect(mig).toContain('UQ_wallet_ledger_booking_spend');
  });
  it('wallet reads are bounded (page + SQL aggregates + batched scan)', () => {
    expect(commerce).toContain('entriesTotal');
    expect(commerce).toContain('findAndCount');
    expect(finance).toContain('GROUP BY "userId", "vendorId"');
    expect(finance).toContain('take(1000).skip(skip)');
  });
  it('migration is in the chain before the RLS sweep', () => {
    const at = runAll.indexOf('wallet-extra-coupons-points-booking.sql');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(runAll.indexOf('rls-deny-all-tables.sql'));
  });
});

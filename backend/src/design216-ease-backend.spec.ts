// Design216 ease (a)+(c) — server-priced extras + vendor full/partial
// policy on product orders. Pure helpers, no Nest/DB.
import { priceOrderExtras, ORDER_EXTRAS_CATALOG } from './order-extras';
import { resolveOrderPaymentPlan } from './order-payment-policy';
import {
  orderIdempotencyFingerprint,
  legacyOrderMatchesContent,
} from './order-idempotency';

describe('order extras server pricing (a)', () => {
  it('catalogue matches the frontend FOOD_EXTRAS display prices', () => {
    expect(ORDER_EXTRAS_CATALOG.map((x) => [x.nameAr, x.price])).toEqual([
      ['جبنة إضافية', 15],
      ['صوص إضافي', 10],
      ['خبز بلدي إضافي', 5],
      ['مشروب غازي', 20],
    ]);
  });
  it('prices codes server-side', () => {
    const r = priceOrderExtras(['extra_cheese', 'soft_drink'], 35);
    expect(r.extrasTotal).toBe(35);
    expect(r.extras.map((x) => x.code)).toEqual(['extra_cheese', 'soft_drink']);
  });
  it('no extras = 0', () => {
    expect(priceOrderExtras(undefined)).toEqual({ extras: [], extrasTotal: 0 });
    expect(priceOrderExtras([], 0).extrasTotal).toBe(0);
  });
  it('rejects tampered claimed total (underpay attempt)', () => {
    expect(() => priceOrderExtras(['extra_cheese'], 0)).toThrow(/مش مطابقة/);
    expect(() => priceOrderExtras(['extra_cheese'], 1)).toThrow(/مش مطابقة/);
    expect(() => priceOrderExtras(undefined, 15)).toThrow(/مش مطابقة/);
  });
  it('rejects unknown and duplicated codes', () => {
    expect(() => priceOrderExtras(['free_lunch'])).toThrow(/غير معروفة/);
    expect(() => priceOrderExtras(['extra_sauce', 'extra_sauce'])).toThrow(
      /مكررة/,
    );
    expect(() => priceOrderExtras('extra_sauce')).toThrow();
  });
  it('extras are idempotency content; no-extras fingerprint is legacy-stable', () => {
    const base = {
      vendorId: 'v',
      items: [{ productId: 'p', quantity: 1 }],
      paymentMethod: 'instapay',
    };
    const withEx = {
      vendorId: 'v',
      items: [{ productId: 'p', quantity: 1, extras: ['extra_cheese'] }],
      paymentMethod: 'instapay',
    };
    expect(orderIdempotencyFingerprint(withEx)).not.toBe(
      orderIdempotencyFingerprint(base),
    );
    expect(
      legacyOrderMatchesContent(
        { vendorId: 'v', paymentMethod: 'instapay', deliveryType: 'delivery' },
        [{ productId: 'p', quantity: 1, extras: [{ code: 'extra_cheese' }] }],
        withEx,
      ),
    ).toBe(true);
    expect(
      legacyOrderMatchesContent(
        { vendorId: 'v', paymentMethod: 'instapay', deliveryType: 'delivery' },
        [{ productId: 'p', quantity: 1, extras: [{ code: 'extra_cheese' }] }],
        base,
      ),
    ).toBe(false);
  });
});

describe('vendor full/partial policy on orders (c)', () => {
  it('legacy vendor (no policy): method decides, unchanged', () => {
    expect(
      resolveOrderPaymentPlan({ paymentMode: null }, 'cash_on_delivery', 200),
    ).toEqual({
      mode: null,
      dueNow: 0,
      balance: 200,
      balanceMethod: 'cash_on_delivery',
    });
    expect(resolveOrderPaymentPlan(null, 'instapay', 200)).toEqual({
      mode: null,
      dueNow: 200,
      balance: 0,
      balanceMethod: null,
    });
  });
  it('online_full rejects cash, due now = total', () => {
    expect(() =>
      resolveOrderPaymentPlan(
        { paymentMode: 'online_full' },
        'cash_on_delivery',
        200,
      ),
    ).toThrow();
    expect(
      resolveOrderPaymentPlan(
        { paymentMode: 'online_full' },
        'bank_transfer',
        200,
      ).dueNow,
    ).toBe(200);
  });
  it('cash_full rejects online, all cash later', () => {
    expect(() =>
      resolveOrderPaymentPlan(
        { paymentMode: 'cash_full' },
        'vodafone_cash',
        200,
      ),
    ).toThrow(/الكاش بس/);
    expect(
      resolveOrderPaymentPlan(
        { paymentMode: 'cash_full' },
        'cash_on_delivery',
        200,
      ),
    ).toEqual({
      mode: 'cash_full',
      dueNow: 0,
      balance: 200,
      balanceMethod: 'cash_on_delivery',
    });
  });
  it('split_cash: deposit now, balance cash on delivery', () => {
    expect(
      resolveOrderPaymentPlan(
        { paymentMode: 'split_cash', depositAmount: 50 },
        'instapay',
        200,
      ),
    ).toEqual({
      mode: 'split_cash',
      dueNow: 50,
      balance: 150,
      balanceMethod: 'cash_on_delivery',
    });
    expect(() =>
      resolveOrderPaymentPlan(
        { paymentMode: 'split_cash', depositAmount: 50 },
        'cash_on_delivery',
        200,
      ),
    ).toThrow(/عربون/);
  });
  it('split_online: deposit now, balance online later; deposit capped at total', () => {
    expect(
      resolveOrderPaymentPlan(
        { paymentMode: 'split_online', depositAmount: 50 },
        'instapay',
        200,
      ),
    ).toEqual({
      mode: 'split_online',
      dueNow: 50,
      balance: 150,
      balanceMethod: 'online',
    });
    expect(
      resolveOrderPaymentPlan(
        { paymentMode: 'split_online', depositAmount: 500 },
        'instapay',
        200,
      ),
    ).toEqual({
      mode: 'split_online',
      dueNow: 200,
      balance: 0,
      balanceMethod: null,
    });
  });
});

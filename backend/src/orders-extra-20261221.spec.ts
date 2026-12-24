// Orders-extra adversarial fixes (2026-12-21): 8 P1 + 12 P2.
// Pure-rule behaviour + source pins for the wiring in the big
// commerce module (same pattern as other adversarial fix specs).
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  walletCoveredPaymentStatus,
  receiptSubmitStage,
  orderHasPayableTotal,
  pharmacyPaymentPlan,
  openRequestMedicineSignal,
  partialLineKey,
  partialRemovalValue,
  replaceRxItemsNote,
  MAX_PENDING_RX_PER_VENDOR,
} from './orders-extra-rules';
import { isStaleOrderRow } from './stale-orders';

const commerce = readFileSync(
  join(__dirname, 'commerce', 'commerce.module.ts'),
  'utf8',
);
const catalog = readFileSync(
  join(__dirname, 'catalog', 'catalog.module.ts'),
  'utf8',
);
const frontend = readFileSync(
  join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);

describe('orders-extra pure rules', () => {
  it('P1-1 deposit-only wallet coverage is partially_paid', () => {
    expect(walletCoveredPaymentStatus(150)).toBe('partially_paid');
    expect(walletCoveredPaymentStatus(0)).toBe('paid');
    expect(commerce).toContain(
      'target.paymentStatus = walletCoveredPaymentStatus(target.balanceDue)',
    );
  });

  it('P1-2 receipt stages: initial and split_online balance only', () => {
    expect(
      receiptSubmitStage({
        status: 'awaiting_payment_confirmation',
        paymentStatus: 'awaiting_payment_confirmation',
        receiptStatus: null,
      }),
    ).toBe('initial');
    // second receipt after confirmed split_cash deposit
    expect(
      receiptSubmitStage({
        status: 'confirmed',
        paymentStatus: 'partially_paid',
        receiptStatus: 'confirmed',
        paymentModeSnapshot: 'split_cash',
        balanceMethod: 'cash_on_delivery',
        balanceDue: 150,
      }),
    ).toBeNull();
    expect(
      receiptSubmitStage({
        status: 'confirmed',
        paymentStatus: 'partially_paid',
        receiptStatus: 'confirmed',
        paymentModeSnapshot: 'split_online',
        balanceMethod: 'online',
        balanceDue: 150,
      }),
    ).toBe('balance');
    expect(commerce).toContain('if (!receiptSubmitStage(o))');
  });

  it('P1-3 unpriced Rx has no payable total; guards wired', () => {
    expect(orderHasPayableTotal({ total: 0 })).toBe(false);
    expect(orderHasPayableTotal({ total: 50 })).toBe(true);
    expect(commerce).toContain(
      'طريقة دفع الروشتة تتختار بعد ما الصيدلي يحدد السعر',
    );
    expect(commerce).toContain(
      'الروشتة لسه ما اتسعّرتش — استنى الصيدلي يحدد السعر الأول',
    );
    expect(commerce).toContain('ماينفعش تأكيد دفع قبل تحديد السعر');
  });

  it('P1-4 pharmacy plan is always online_full', () => {
    expect(pharmacyPaymentPlan(200)).toEqual({
      mode: 'online_full',
      dueNow: 200,
      balance: 0,
      balanceMethod: null,
    });
    expect(commerce).toContain('pharmacyPaymentPlan(_tot)');
    expect(commerce).toContain('pharmacyPaymentPlan(rxNet)');
    expect(catalog).toContain(
      'سياسة التقسيط أو الكاش الكامل مش متاحة للصيدليات',
    );
  });

  it('P1-5 scoped employees price / reject / partial-offer', () => {
    expect(commerce).toContain(
      "await this.receiptActorKind(v, user, 'orders.update_status')",
    );
    expect(commerce).toContain(
      "await this.receiptActorKind(v, user, 'orders.cancel')",
    );
    expect(commerce).toContain('مينفعش تسعّر روشتتك انت بصلاحية موظف');
    expect(commerce).toContain(
      "@RequirePermissions('orders.cancel')\n  @Post(':id/reject')",
    );
  });

  it('P1-6 wallet settles on Rx when price+method complete', () => {
    expect(commerce).toContain('private async settleRxWallet');
    expect(commerce).toContain('await this.settleRxWallet(o, v, user)');
  });

  it('P1-7 removing every unit is not a partial offer', () => {
    expect(commerce).toContain('ده رفض كامل للطلب مش عرض جزئي');
    expect(commerce).toContain('إلغاء كامل بدل عرض جزئي فارغ');
  });

  it('P1-8 open request medicine signal routes to Rx', () => {
    expect(openRequestMedicineSignal('عاوز دواء للضغط', 'محل')).toBe(true);
    expect(openRequestMedicineSignal('هات من الصيدلية', 'محل')).toBe(true);
    expect(openRequestMedicineSignal('عاوز دوا', 'محل')).toBe(true);
    expect(openRequestMedicineSignal('كيلو سكر وزيت', 'سوبر ماركت')).toBe(
      false,
    );
    expect(commerce).toContain(
      'openRequestMedicineSignal(requestText, shopName)',
    );
  });

  it('P2-1/P2-2 edit permission + availability/extras checks', () => {
    expect(commerce).toContain(
      "@RequirePermissions('orders.create')\n  @Post(':id/edit')",
    );
    expect(commerce).toContain('if (!p.isAvailable && it.quantity > oldQty)');
    expect(commerce).toContain("!['restaurants', 'food'].includes(_editSlug)");
  });

  it('P2-3 partial line identity + extras-inclusive value', () => {
    expect(partialLineKey('p', 'L', [{ code: 'b' }, { code: 'a' }])).toBe(
      'p|L|a,b',
    );
    expect(partialLineKey('p', 'M', [])).not.toBe(partialLineKey('p', 'L', []));
    // line total 240 for 2 (price 100 + extras 20 each)
    expect(partialRemovalValue({ quantity: 2, total: 240 }, 1)).toBe(120);
    expect(partialRemovalValue({ quantity: 2, total: 240 }, 2)).toBe(240);
  });

  it('P2-4 edit/exchange void pending partial offer', () => {
    const voids = commerce.match(/voidPendingPartialOffer\(o\.id\)/g) ?? [];
    expect(voids.length).toBeGreaterThanOrEqual(3);
  });

  it('P2-5 Rx needs image or details + pending cap', () => {
    expect(MAX_PENDING_RX_PER_VENDOR).toBe(5);
    expect(commerce).toContain('ابعت صورة الروشتة أو اكتب تفاصيل الأدوية');
    expect(commerce).toContain('rx-pending:${user.id}:${vendor.id}');
  });

  it('P2-6 reprice replaces medicines note, capped', () => {
    const once = replaceRxItemsNote('ملاحظة العميل', 'أ');
    const twice = replaceRxItemsNote(once, 'ب');
    expect(twice).toBe('ملاحظة العميل — أدوية: ب');
    expect(replaceRxItemsNote('أدوية: قديم', 'جديد')).toBe('أدوية: جديد');
    expect(
      replaceRxItemsNote('x'.repeat(3000), 'y'.repeat(2000)).length,
    ).toBeLessThanOrEqual(2000);
  });

  it('P2-7 coupon applies at Rx method choice (server + UI)', () => {
    expect(commerce).toContain('couponCode?: unknown');
    expect(commerce).toContain('couponText,');
    expect(frontend).toContain('id="rx-coupon"');
    expect(frontend).toContain('couponCode: rxCoupon');
  });

  it('P2-8 exchange blocked while preparing + serialised', () => {
    expect(commerce).toContain('exchangeOrderItemLocked');
    expect(commerce).toContain("'preparing',");
    expect(commerce).toContain("'with_courier',");
  });

  it('P2-9 delivered delete never restocks', () => {
    expect(commerce).toContain("lockedOrder.status !== 'delivered'");
  });

  it('P2-10 delivery-group replay checks content', () => {
    expect(commerce).toContain('Orders-extra P2-10');
  });

  it('P2-11 unpriced Rx is never stale; clock starts at pricing', () => {
    const now = new Date('2026-12-21T12:00:00Z');
    const base = {
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
      receiptStatus: null,
      createdAt: new Date(now.getTime() - 72 * 3600 * 1000),
    };
    expect(isStaleOrderRow({ ...base, total: 0 }, now)).toBe(false);
    expect(
      isStaleOrderRow(
        {
          ...base,
          total: 100,
          payableSince: new Date(now.getTime() - 3600 * 1000),
        },
        now,
      ),
    ).toBe(false);
    expect(isStaleOrderRow({ ...base, total: 100 }, now)).toBe(true);
    expect(commerce).toContain('orderPricedAt');
  });

  it('P2-12 Rx image stripped from reads, narrower private guard', () => {
    expect(commerce).toContain('...pickFields(o, ORDER_FIELDS[viewer])');
    expect(commerce).toContain('hasRxImage: !!o.rxImageDataUrl');
    expect(commerce).toContain("if (!allowed && k === 'rx')");
  });
});

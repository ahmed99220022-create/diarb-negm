// Team E ease/customer-flow fixes (2026-12-15, local synthetic only):
// coupon survives fee-quote re-render, guest cart shows subtotal,
// toast never blocks taps, cart->checkout double-tap lock,
// checkout submit unlock on rejection.
import * as fs from 'fs';
import * as path from 'path';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('team E ease frontend', () => {
  it('fee-quote re-render keeps coupon on first vendor + grand online', () => {
    const i = html.indexOf('function w3RenderFeeLines(');
    const body = html.slice(i, i + 4000);
    expect(body).toContain('couponDiscount()');
    expect(body).toContain('idx===0 ? Math.max(0, sub - _disc) : sub');
    // design216: coupon-discounted tot feeds the pay-when plan;
    // grand online is the summed due-now, never raw subtotal.
    expect(body).toContain('dnOrderPayPlan(bizOf(bid), method, tot)');
    expect(body).toContain('gt2.textContent = egp(_onlineNow)');
    expect(body).not.toContain('gt2.textContent = egp(cartSubtotal())');
  });

  it('guest cart shows subtotal before registration gate', () => {
    expect(html).toContain('المجموع الفرعي (قبل رسوم التوصيل)');
    expect(html).toContain('_guestSub');
  });

  it('toast zone fixed overlay, close button tappable', () => {
    // stage7 union: screens-ux2 fixed overlay default z-420 (pre-existing on stage6; toast-blocks-clicks OPEN P2)
    expect(html).toMatch(/\.toast-zone\{position:fixed;z-index:420;/);
    // modal context lifts it above overlay 500 (A11Y2-1)
    expect(html).toContain(
      'body.dn-ask-open .toast-zone{position:fixed;z-index:520;',
    );
    // stage7 size: identical toast/banner toast-x blocks merged into
    // one declaration; the 44px tap target assertion is unchanged.
    expect(html).toMatch(
      /\.toast \.toast-x,\.dn-inline-banner \.toast-x\{[^}]*min-width:44px/,
    );
  });

  it('placeOrder double-tap lock released after load settles', () => {
    expect(html).toContain('if(window.__placeOrderBusy) return;');
    expect(html).toContain('window.__placeOrderBusy = true;');
    expect(html).toContain('window.__placeOrderBusy = false;');
  });

  it('checkout submit unlocks on rejection, not only success', () => {
    expect(html).toContain(
      "seq.catch(function(){ dnSubmitUnlock('checkout'); });",
    );
  });
  it('in-section search filters vendor biz cards', () => {
    expect(html).toContain(
      "w45FilterCards(this, \\'.biz-card\\', \\'.biz-grid\\')",
    );
  });
  it('tracking stepper covers confirmed/payment stages', () => {
    expect(html).toContain('awaiting_payment_confirmation:0');
    expect(html).toContain('confirmed:1, preparing:1');
  });
});

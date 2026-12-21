// «اطلب أي حاجة» — اختبارات وحدة للمنطق النقي (open-request.ts):
// الكاش عند التسليم، الإلغاء قبل الشراء بس، وتسجيل مبلغ الشراء.
import {
  isValidOpenRequestText,
  isValidOpenRequestShop,
  isValidPurchaseAmount,
  cashTotalDue,
  canCancelOpenRequest,
  canRecordPurchase,
  purchaseAmountRejection,
  OPEN_REQUEST_RECEIPT_REQUIRED_ABOVE_EGP,
} from './open-request';

describe('«اطلب أي حاجة» — منطق نقي', () => {
  it('نص الطلب: 3–500 حرف بعد القصّ', () => {
    expect(isValidOpenRequestText('عيش بلدي وجبنة')).toBe(true);
    expect(isValidOpenRequestText('ab')).toBe(false);
    expect(isValidOpenRequestText('   ')).toBe(false);
    expect(isValidOpenRequestText('x'.repeat(501))).toBe(false);
    expect(isValidOpenRequestText('x'.repeat(500))).toBe(true);
    expect(isValidOpenRequestText(42)).toBe(false);
  });

  it('اسم المحل: 2–120 حرف بعد القصّ', () => {
    expect(isValidOpenRequestShop('سوبر ماركت الخير')).toBe(true);
    expect(isValidOpenRequestShop('م')).toBe(false);
    expect(isValidOpenRequestShop('')).toBe(false);
    expect(isValidOpenRequestShop(null)).toBe(false);
  });

  it('مبلغ الشراء: موجب وتحت السقف', () => {
    expect(isValidPurchaseAmount(120)).toBe(true);
    expect(isValidPurchaseAmount(0)).toBe(false);
    expect(isValidPurchaseAmount(-5)).toBe(false);
    expect(isValidPurchaseAmount(1000001)).toBe(false);
    expect(isValidPurchaseAmount(NaN)).toBe(false);
    expect(isValidPurchaseAmount('120')).toBe(false);
  });

  it('الكاش عند التسليم = ثمن الحاجة + الأجرة الثابتة؛ وصفر قبل الشراء إلا الأجرة', () => {
    // ثمن الحاجة 120 + أجرة مدينة 15 = 135 كاش عند التسليم.
    expect(cashTotalDue(120, 15)).toBe(135);
    // قبل ما المندوب يشتري: الكاش المستحق هو الأجرة بس.
    expect(cashTotalDue(null, 15)).toBe(15);
    expect(cashTotalDue(undefined, 35)).toBe(35);
    // بلا أجرة وبلا شراء: صفر — مفيش مبلغ مخترع.
    expect(cashTotalDue(null, null)).toBe(0);
    expect(cashTotalDue(0, 0)).toBe(0);
  });

  it('الإلغاء مسموح قبل الشراء بس — بعد ما المندوب يدفع مينفعش', () => {
    expect(canCancelOpenRequest('new', false)).toBe(true);
    expect(canCancelOpenRequest('with_courier', false)).toBe(true);
    expect(canCancelOpenRequest('new', true)).toBe(false);
    expect(canCancelOpenRequest('with_courier', true)).toBe(false);
    expect(canCancelOpenRequest('on_way', false)).toBe(false);
    expect(canCancelOpenRequest('delivered', false)).toBe(false);
  });

  it('تسجيل مبلغ الشراء: قبل «في الطريق» بس، وبلا تسليم/إلغاء', () => {
    expect(canRecordPurchase('accepted', 'with_courier')).toBe(true);
    expect(canRecordPurchase('picked_up', 'with_courier')).toBe(true);
    expect(canRecordPurchase('on_way', 'on_way')).toBe(false);
    expect(canRecordPurchase('delivered', 'delivered')).toBe(false);
    expect(canRecordPurchase('accepted', 'cancelled')).toBe(false);
    expect(canRecordPurchase('pending', 'new')).toBe(false);
  });
});

// Delivery-extra adversarial fix P2-7 (2026-12-21).
describe('purchase amount rejection rules', () => {
  it('large amount needs a receipt photo', () => {
    expect(
      purchaseAmountRejection({
        amount: OPEN_REQUEST_RECEIPT_REQUIRED_ABOVE_EGP + 1,
        previousAmount: null,
        deliveryStatus: 'accepted',
        hasReceiptPhoto: false,
      }),
    ).toBeTruthy();
    expect(
      purchaseAmountRejection({
        amount: OPEN_REQUEST_RECEIPT_REQUIRED_ABOVE_EGP + 1,
        previousAmount: null,
        deliveryStatus: 'accepted',
        hasReceiptPhoto: true,
      }),
    ).toBeNull();
  });

  it('increase after pickup is refused; decrease is a correction', () => {
    expect(
      purchaseAmountRejection({
        amount: 150,
        previousAmount: 100,
        deliveryStatus: 'picked_up',
        hasReceiptPhoto: true,
      }),
    ).toBeTruthy();
    expect(
      purchaseAmountRejection({
        amount: 90,
        previousAmount: 100,
        deliveryStatus: 'picked_up',
        hasReceiptPhoto: false,
      }),
    ).toBeNull();
    expect(
      purchaseAmountRejection({
        amount: 150,
        previousAmount: 100,
        deliveryStatus: 'accepted',
        hasReceiptPhoto: false,
      }),
    ).toBeTruthy();
    expect(
      purchaseAmountRejection({
        amount: 150,
        previousAmount: 100,
        deliveryStatus: 'accepted',
        hasReceiptPhoto: true,
      }),
    ).toBeNull();
  });
});

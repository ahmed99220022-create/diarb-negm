// R3-D503 — بصمة محتوى idempotency: نفس المحتوى نفس البصمة
// (بأي ترتيب أصناف/صيغ مكافئة)، وأي تغيير محتوى بصمة مختلفة؛
// وطلبات legacy بلا بصمة تُقارن بحقولها المخزنة.
import {
  orderIdempotencyFingerprint,
  openRequestIdempotencyFingerprint,
  legacyOrderMatchesContent,
  legacyOpenRequestMatchesContent,
} from './order-idempotency';
import type {
  OrderIdempotencyInput,
  StoredOrderForIdempotency,
} from './order-idempotency';

const BASE: OrderIdempotencyInput & {
  items: NonNullable<OrderIdempotencyInput['items']>;
} = {
  vendorId: 'v1',
  items: [
    { productId: 'p1', quantity: 2, size: 'L' },
    { productId: 'p2', quantity: 1 },
  ],
  deliveryType: 'delivery',
  paymentMethod: 'instapay',
  addressId: 'a1',
  place: 'ديرب نجم',
  notes: 'بدون بصل',
  deliveryPhone: '0100 000 0001',
  couponCode: 'diarb10',
};

describe('R3-D503 — بصمة محتوى الطلب', () => {
  it('نفس المحتوى = نفس البصمة (ترتيب الأصناف وصيغ مكافئة لا تغيّرها)', () => {
    const fp = orderIdempotencyFingerprint(BASE);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(orderIdempotencyFingerprint({ ...BASE })).toBe(fp);
    expect(
      orderIdempotencyFingerprint({
        ...BASE,
        items: [...BASE.items].reverse(),
      }),
    ).toBe(fp);
    expect(
      orderIdempotencyFingerprint({
        ...BASE,
        couponCode: 'DIARB10',
        deliveryPhone: '01000000001',
        notes: '  بدون بصل  ',
      }),
    ).toBe(fp);
    // deliveryGroupId مستبعد عمدًا: نافذة شراء جديدة بنفس النية.
    expect(
      orderIdempotencyFingerprint({
        ...BASE,
        deliveryGroupId: 'dg-new',
      } as OrderIdempotencyInput),
    ).toBe(fp);
  });
  it('أي تغيير محتوى = بصمة مختلفة', () => {
    const fp = orderIdempotencyFingerprint(BASE);
    const variants: OrderIdempotencyInput[] = [
      {
        ...BASE,
        items: [{ productId: 'p1', quantity: 3, size: 'L' }, BASE.items[1]],
      },
      {
        ...BASE,
        items: [{ productId: 'p9', quantity: 2, size: 'L' }, BASE.items[1]],
      },
      {
        ...BASE,
        items: [{ productId: 'p1', quantity: 2, size: 'M' }, BASE.items[1]],
      },
      { ...BASE, addressId: 'a2' },
      { ...BASE, place: 'بهنيا' },
      { ...BASE, notes: 'حار جدًا' },
      { ...BASE, notes: undefined },
      { ...BASE, couponCode: 'OTHER5' },
      { ...BASE, couponCode: undefined },
      { ...BASE, paymentMethod: 'cash_on_delivery' },
      { ...BASE, deliveryType: 'pickup' },
      { ...BASE, deliveryPhone: '01110000001' },
      { ...BASE, vendorId: 'v2' },
      { ...BASE, useWalletCredit: false },
    ];
    for (const v of variants) {
      expect(orderIdempotencyFingerprint(v)).not.toBe(fp);
    }
  });
  it('طلب مفتوح: النص/المحل/العنوان/الهاتف كلها في البصمة', () => {
    const open = {
      requestText: 'كيلو جبنة',
      shopName: 'محل أبو أحمد',
      addressId: 'a1',
      deliveryPhone: '01000000001',
    };
    const fp = openRequestIdempotencyFingerprint(open);
    expect(openRequestIdempotencyFingerprint({ ...open })).toBe(fp);
    expect(
      openRequestIdempotencyFingerprint({
        ...open,
        deliveryPhone: '01110000001',
      }),
    ).not.toBe(fp);
    expect(
      openRequestIdempotencyFingerprint({ ...open, requestText: 'كيلو لبن' }),
    ).not.toBe(fp);
    expect(
      openRequestIdempotencyFingerprint({ ...open, addressId: 'a2' }),
    ).not.toBe(fp);
    // بصمة الطلب المفتوح لا تصادم بصمة طلب عادي أبدًا.
    expect(fp).not.toBe(orderIdempotencyFingerprint(BASE));
  });
});

describe('R3-D503 — مقارنة legacy بلا بصمة', () => {
  const prior: StoredOrderForIdempotency = {
    vendorId: 'v1',
    isOpenRequest: false,
    addressId: 'a1',
    deliveryPhone: '01000000001',
    deliveryType: 'delivery',
    paymentMethod: 'instapay',
    place: 'ديرب نجم',
    notes: 'بدون بصل',
    couponCode: 'DIARB10',
    walletCreditApplied: 0,
  };
  const priorItems = [
    { productId: 'p2', quantity: 1, size: null },
    { productId: 'p1', quantity: 2, size: 'L' },
  ];
  it('نفس المحتوى يطابق، وأي تغيير لا يطابق', () => {
    expect(legacyOrderMatchesContent(prior, priorItems, BASE)).toBe(true);
    expect(
      legacyOrderMatchesContent(prior, priorItems, {
        ...BASE,
        notes: 'ملاحظة تانية',
      }),
    ).toBe(false);
    expect(
      legacyOrderMatchesContent(prior, priorItems, {
        ...BASE,
        addressId: 'a2',
      }),
    ).toBe(false);
    expect(
      legacyOrderMatchesContent(prior, priorItems, {
        ...BASE,
        couponCode: undefined,
      }),
    ).toBe(false);
    expect(
      legacyOrderMatchesContent(
        prior,
        [{ productId: 'p1', quantity: 1, size: 'L' }],
        BASE,
      ),
    ).toBe(false);
  });
  it('place مشتق من العنوان: غيابه في الإرسال مع نفس العنوان يطابق', () => {
    expect(
      legacyOrderMatchesContent(prior, priorItems, {
        ...BASE,
        place: undefined,
      }),
    ).toBe(true);
    expect(
      legacyOrderMatchesContent(prior, priorItems, { ...BASE, place: 'بهنيا' }),
    ).toBe(false);
  });
  it('روشتة legacy: طريقة دفع اختيرت لاحقًا لا تكسر إعادة الإرسال', () => {
    const rxPrior = {
      ...prior,
      paymentMethod: 'instapay',
      notes: 'روشتة مرفوعة: x',
      couponCode: null,
    };
    const rxDto = {
      vendorId: 'v1',
      items: [],
      deliveryType: 'delivery',
      addressId: 'a1',
      place: 'ديرب نجم',
      notes: 'روشتة مرفوعة: x',
      deliveryPhone: '01000000001',
    };
    expect(legacyOrderMatchesContent(rxPrior, [], rxDto)).toBe(true);
    expect(
      legacyOrderMatchesContent(rxPrior, [], {
        ...rxDto,
        notes: 'روشتة تانية',
      }),
    ).toBe(false);
  });
  it('طلب مفتوح legacy يطابق محتواه فقط', () => {
    const openPrior: StoredOrderForIdempotency = {
      isOpenRequest: true,
      vendorId: null,
      addressId: 'a1',
      openRequestText: 'كيلو جبنة',
      shopName: 'محل أبو أحمد',
      place: 'ديرب نجم',
      deliveryPhone: '01000000001',
    };
    const dto = {
      requestText: 'كيلو جبنة',
      shopName: 'محل أبو أحمد',
      addressId: 'a1',
      deliveryPhone: '01000000001',
    };
    expect(legacyOpenRequestMatchesContent(openPrior, dto)).toBe(true);
    expect(
      legacyOpenRequestMatchesContent(openPrior, {
        ...dto,
        deliveryPhone: '01110000001',
      }),
    ).toBe(false);
    expect(legacyOrderMatchesContent(openPrior, [], BASE)).toBe(false);
  });
});

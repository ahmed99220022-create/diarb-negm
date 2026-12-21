// الطلب الدوري المتكرر — اختبارات الخدمة بمستودعات مزيفة (بلا DB وبلا HTTP).
// يثبت قواعد الفلوس الصارمة على مستوى الخدمة:
//  - التوليد ينشئ مسودة + إشعارًا فقط — لا طلب ولا خصم ولا createOrder.
//  - المسودة تنتهي بعد 12 ساعة ولا تؤكد بعدها.
//  - التأكيد الصريح وحده ينشئ الطلب (عبر createOrder العادي).
//  - الإلغاء يوقف المسودات الجاية فورًا ويلغي المعلقة.
// نمط الموكّات من auth/logout.spec.ts؛ موديول التجارة موكّى كله
// (الخدمة تحتاجه كرمز حقن فقط).
jest.mock('../commerce/commerce.module', () => ({
  CommerceService: class MockCommerceService {},
}));
import { RecurringService } from './recurring.service';
import {
  RECURRING_DRAFT_CONFIRM_HOURS,
  nextWeeklyRun,
} from './recurring-schedule';

type DraftRow = {
  status: string;
  recurringOrderId?: string;
  subtotal: number;
  deliveryFee: number;
  items: Array<{ nameSnapshot: string }>;
  expiresAt: string | Date;
};
type NotifRow = {
  userId: string;
  type: string;
  bodyAr: string;
  titleAr: string;
};
type OrderDto = {
  vendorId: string;
  items: Array<{ productId: string; quantity: number; size?: unknown }>;
  paymentMethod: string;
  addressId: string;
};

function stubRepo(extra: Record<string, unknown> = {}) {
  // سلسلة createQueryBuilder واحدة ثابتة: getMany المهيأ في الاختبار
  // هو نفسه ما يناديه sweep (إعادة الإنشاء في كل نداء كانت تُضيّع التهيئة).
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue([]),
  };
  return {
    __qb: qb,
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((x: unknown) => x),
    save: jest.fn((x: unknown) =>
      Promise.resolve({
        ...(x as Record<string, unknown>),
        id: (x as Record<string, unknown>).id ?? 'row-1',
        createdAt: new Date(),
      }),
    ),
    count: jest.fn().mockResolvedValue(0),
    // workflow2: conditional claims (pending->confirmed/cancelled)
    // land on the fake row; affected 1 like a winning DB update.
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    createQueryBuilder: jest.fn(() => qb),
    ...extra,
  };
}

const CUSTOMER = {
  id: 'cust-1',
  sub: 'cust-1',
  phone: '01012345678',
  role: 'customer',
} as never;
const ADMIN = {
  id: 'admin-1',
  sub: 'admin-1',
  phone: '01000000000',
  role: 'admin',
} as never;
const VENDOR_ID = '11111111-1111-4111-8111-111111111111';
const SUB_ID = '44444444-4444-4444-8444-444444444444';
const DRAFT_ID = '55555555-5555-4555-8555-555555555555';
const PRODUCT_ID = '22222222-2222-4222-8222-222222222222';
const ADDRESS_ID = '33333333-3333-4333-8333-333333333333';

function makeService(overrides: Record<string, unknown> = {}) {
  const subs = stubRepo();
  const drafts = stubRepo();
  const vendors = stubRepo();
  const products = stubRepo();
  const addresses = stubRepo();
  const notifications = stubRepo();
  const users = stubRepo();
  const commerce = {
    createOrder: jest.fn((...args: [unknown, OrderDto]) => {
      void args;
      return Promise.resolve({ id: 'order-1', orderNumber: 'DN-1' });
    }),
    quoteDeliveryFees: jest.fn().mockResolvedValue({ totalFee: 20 }),
  };
  const cats = stubRepo();
  cats.findOne.mockResolvedValue({
    id: 'c1',
    slug: 'supermarkets',
    isActive: true,
  });
  const svc = new RecurringService(
    subs as never,
    drafts as never,
    vendors as never,
    products as never,
    addresses as never,
    notifications as never,
    users as never,
    commerce as never,
    undefined,
    undefined,
    cats as never,
  );
  return {
    svc,
    subs,
    drafts,
    vendors,
    products,
    addresses,
    notifications,
    users,
    commerce,
    ...overrides,
  };
}

function approvedVendor() {
  return {
    id: VENDOR_ID,
    nameAr: 'سوبر ماركت الخير',
    status: 'approved',
    categoryId: 'c1',
    categorySlug: 'supermarkets',
    paymentDetails: {},
    enabledPaymentMethods: null,
  };
}
function availableProduct(price = 50) {
  return {
    id: PRODUCT_ID,
    vendorId: VENDOR_ID,
    nameAr: 'عيش بلدي',
    price,
    isAvailable: true,
    stock: 100,
  };
}
function validDto() {
  return {
    name: 'طلب الخميس من سوبر ماركت الخير',
    vendorId: VENDOR_ID,
    items: [{ productId: PRODUCT_ID, quantity: 2 }],
    dayOfWeek: 4,
    timeOfDay: '10:00',
    addressId: ADDRESS_ID,
    deliveryType: 'delivery' as const,
    paymentMethod: 'cash_on_delivery',
  };
}

describe('RecurringService — الإنشاء', () => {
  it('ينشئ اشتراكًا نشطًا بموعد جاي (الخميس الجاي 10:00 بتوقيت القاهرة)', async () => {
    const { svc, vendors, products, addresses, subs } = makeService();
    vendors.findOne.mockResolvedValue(approvedVendor());
    products.findOne.mockResolvedValue(availableProduct());
    addresses.findOne.mockResolvedValue({
      id: ADDRESS_ID,
      userId: 'cust-1',
    });
    const out = await svc.create(CUSTOMER, validDto());
    expect(out.status).toBe('active');
    expect(out.vendorName).toBe('سوبر ماركت الخير');
    expect(new Date(out.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    const savedSub = subs.save.mock.calls[0][0] as {
      dayOfWeek: number;
      timeOfDay: string;
    };
    expect(savedSub.dayOfWeek).toBe(4);
    expect(savedSub.timeOfDay).toBe('10:00');
  });
  it('يرفض تاجرًا موقوفًا أو غير معتمد، ومنتجًا من تاجر آخر، ويومًا غير صحيح', async () => {
    const { svc, vendors, products, addresses } = makeService();
    addresses.findOne.mockResolvedValue({
      id: ADDRESS_ID,
      userId: 'cust-1',
    });
    vendors.findOne.mockResolvedValue({
      ...approvedVendor(),
      status: 'suspended',
    });
    await expect(svc.create(CUSTOMER, validDto())).rejects.toThrow(
      'النشاط موقوف مؤقتًا',
    );
    vendors.findOne.mockResolvedValue({
      ...approvedVendor(),
      status: 'pending',
    });
    await expect(svc.create(CUSTOMER, validDto())).rejects.toThrow(
      'النشاط لسه مش معتمد',
    );
    vendors.findOne.mockResolvedValue(approvedVendor());
    products.findOne.mockResolvedValue(null);
    await expect(svc.create(CUSTOMER, validDto())).rejects.toThrow(
      'المنتج غير موجود عند النشاط ده',
    );
    await expect(
      svc.create(CUSTOMER, { ...validDto(), dayOfWeek: 7 }),
    ).rejects.toThrow();
  });
});

describe('RecurringService — التوليد (sweep): مسودة + إشعار فقط، لا طلب ولا خصم', () => {
  function dueSub() {
    return {
      id: SUB_ID,
      userId: 'cust-1',
      vendorId: VENDOR_ID,
      name: 'طلب الخميس',
      items: [{ productId: PRODUCT_ID, quantity: 2, size: null }],
      dayOfWeek: 4,
      timeOfDay: '10:00',
      addressId: ADDRESS_ID,
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      status: 'active',
      nextRunAt: new Date(Date.now() - 60 * 1000),
    };
  }
  function wireDue(
    ctx: ReturnType<typeof makeService>,
    sub: Record<string, unknown>,
  ) {
    (
      ctx.subs as unknown as { __qb: { getMany: jest.Mock } }
    ).__qb.getMany.mockResolvedValue([sub]);
    ctx.vendors.findOne.mockResolvedValue(approvedVendor());
    ctx.addresses.findOne.mockResolvedValue({
      id: ADDRESS_ID,
      userId: 'cust-1',
    });
    ctx.products.find.mockResolvedValue([availableProduct(50)]);
    ctx.drafts.findOne.mockResolvedValue(null);
    ctx.drafts.find.mockResolvedValue([]);
  }
  it('يولّد مسودة مسعّرة من الأسعار الحية + إشعارًا، ويقدّم الموعد أسبوعًا — من غير أي طلب', async () => {
    const ctx = makeService();
    const sub = dueSub();
    wireDue(ctx, sub);
    const now = new Date();
    const report = await ctx.svc.sweep(now);
    expect(report.generated).toHaveLength(1);
    expect(report.errors).toEqual([]);
    // المسودة: لقطة حية (50 × 2 = 100) + رسوم توصيل + انتهاء بعد 12 ساعة.
    const created = ctx.drafts.save.mock.calls
      .map((c) => c[0] as DraftRow)
      .find((d) => d.status === 'pending');
    if (!created) throw new Error('pending draft was not saved');
    expect(Number(created.subtotal)).toBe(100);
    expect(Number(created.deliveryFee)).toBe(20);
    // Coverage1 P1-5: total includes the delivery fee.
    expect(Number((created as { total?: number }).total)).toBe(120);
    expect(created.items[0].nameSnapshot).toBe('عيش بلدي');
    const expiresInH =
      (new Date(created.expiresAt).getTime() - now.getTime()) / 3600000;
    expect(expiresInH).toBeCloseTo(RECURRING_DRAFT_CONFIRM_HOURS, 5);
    // الإشعار للعميل بنوع الطلب الدوري.
    const notif = ctx.notifications.save.mock.calls[0][0] as NotifRow;
    expect(notif.userId).toBe('cust-1');
    expect(notif.type).toBe('recurring-order');
    expect(String(notif.bodyAr)).toMatch(/12 ساعة/);
    // الموعد الجاي هو وقوع (الخميس 10:00) التالي بعد now — لا توليد
    // مكرر كل 15 دقيقة، ولا قفز أسبوع كامل إن كان موعد الأسبوع ده لسه مجاش.
    expect(new Date(sub.nextRunAt).getTime()).toBe(
      nextWeeklyRun(4, '10:00', now).getTime(),
    );
    expect(new Date(sub.nextRunAt).getTime()).toBeGreaterThan(now.getTime());
    // قاعدة الفلوس: التوليد لا ينشئ طلبًا ولا يلمس الدفع إطلاقًا.
    expect(ctx.commerce.createOrder).not.toHaveBeenCalled();
  });
  it('لا يولّد مسودة ثانية بينما معلقة موجودة (idempotent)', async () => {
    const ctx = makeService();
    const sub = dueSub();
    wireDue(ctx, sub);
    ctx.drafts.findOne.mockResolvedValue({
      id: '66666666-6666-4666-8666-666666666666',
      recurringOrderId: SUB_ID,
      status: 'pending',
      expiresAt: new Date(Date.now() + 3600000),
    });
    const report = await ctx.svc.sweep(new Date());
    expect(report.generated).toHaveLength(0);
    const created = ctx.drafts.save.mock.calls
      .map((c) => c[0] as DraftRow)
      .filter((d) => d.status === 'pending' && d.recurringOrderId === SUB_ID);
    expect(created).toHaveLength(0);
    expect(ctx.notifications.save).not.toHaveBeenCalled();
  });
  it('يتخطى الأسبوع (مع إشعار) لو صنف غير متوفر — بلا مسودة وبلا طلب', async () => {
    const ctx = makeService();
    const sub = dueSub();
    wireDue(ctx, sub);
    ctx.products.find.mockResolvedValue([
      { ...availableProduct(), isAvailable: false },
    ]);
    const report = await ctx.svc.sweep(new Date());
    expect(report.generated).toHaveLength(0);
    expect(report.skipped).toEqual([
      { subscriptionId: SUB_ID, reason: 'items-unavailable' },
    ]);
    expect(
      (ctx.notifications.save.mock.calls[0][0] as NotifRow).titleAr,
    ).toMatch(/تعذّر تجهيز/);
    expect(ctx.commerce.createOrder).not.toHaveBeenCalled();
  });
  it('ينهي المسودات المعلقة المنتهية (12 ساعة) ولا يولّد مكانها شيئًا', async () => {
    const ctx = makeService();
    const stale = {
      id: '77777777-7777-4777-8777-777777777777',
      recurringOrderId: SUB_ID,
      userId: 'cust-1',
      status: 'pending',
      expiresAt: new Date(Date.now() - 1000),
    };
    ctx.drafts.find.mockResolvedValue([stale]);
    const report = await ctx.svc.sweep(new Date());
    expect(report.expired).toEqual([
      {
        draftId: '77777777-7777-4777-8777-777777777777',
        subscriptionId: SUB_ID,
      },
    ]);
    expect(stale.status).toBe('expired');
    expect(report.generated).toHaveLength(0);
  });
  it('زر المالك اليدوي: غير المالك 403', async () => {
    const { svc } = makeService();
    await expect(svc.runSweep(CUSTOMER)).rejects.toThrow('لمالك المنصة بس');
    const report = await svc.runSweep(ADMIN);
    expect(report.generated).toEqual([]);
  });
});

describe('RecurringService — التأكيد والإلغاء', () => {
  function pendingDraft() {
    return {
      id: DRAFT_ID,
      recurringOrderId: SUB_ID,
      userId: 'cust-1',
      vendorId: VENDOR_ID,
      items: [
        {
          productId: PRODUCT_ID,
          nameSnapshot: 'عيش بلدي',
          priceSnapshot: 50,
          quantity: 2,
          size: null,
          total: 100,
        },
      ],
      subtotal: 100,
      deliveryFee: 20,
      total: 120,
      status: 'pending',
      scheduledFor: new Date(),
      expiresAt: new Date(Date.now() + 3600000),
      confirmedOrderId: null,
    };
  }
  function activeSub() {
    return {
      id: SUB_ID,
      userId: 'cust-1',
      vendorId: VENDOR_ID,
      name: 'طلب الخميس',
      items: [{ productId: PRODUCT_ID, quantity: 2 }],
      dayOfWeek: 4,
      timeOfDay: '10:00',
      addressId: ADDRESS_ID,
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      status: 'active',
      nextRunAt: new Date(Date.now() + 7 * 86400000),
    };
  }
  it('التأكيد الصريح ينشئ طلبًا عاديًا عبر createOrder (وينتظر الدفع بالإيصال بعدها)', async () => {
    const ctx = makeService();
    const d = pendingDraft();
    ctx.drafts.findOne.mockResolvedValue(d);
    ctx.subs.findOne.mockResolvedValue(activeSub());
    ctx.vendors.findOne.mockResolvedValue(approvedVendor());
    const out = await ctx.svc.confirmDraft(CUSTOMER, DRAFT_ID, {
      paymentMethod: 'cash_on_delivery',
    });
    expect(ctx.commerce.createOrder).toHaveBeenCalledTimes(1);
    const dto = ctx.commerce.createOrder.mock.calls[0][1];
    expect(dto.vendorId).toBe(VENDOR_ID);
    expect(dto.items).toEqual([
      { productId: PRODUCT_ID, quantity: 2, size: undefined },
    ]);
    expect(dto.paymentMethod).toBe('cash_on_delivery');
    expect(dto.addressId).toBe(ADDRESS_ID);
    expect(d.status).toBe('confirmed');
    expect(d.confirmedOrderId).toBe('order-1');
    expect(out.draft.status).toBe('confirmed');
  });
  it('التأكيد يستخدم طريقة الاشتراك المفضلة إن لم تُرسل طريقة، ويرفض بلا أي طريقة', async () => {
    const ctx = makeService();
    const d = pendingDraft();
    ctx.drafts.findOne.mockResolvedValue(d);
    ctx.subs.findOne.mockResolvedValue(activeSub());
    ctx.vendors.findOne.mockResolvedValue(approvedVendor());
    await ctx.svc.confirmDraft(CUSTOMER, DRAFT_ID, {});
    expect(ctx.commerce.createOrder.mock.calls[0][1].paymentMethod).toBe(
      'cash_on_delivery',
    );
    const ctx2 = makeService();
    const d2 = pendingDraft();
    ctx2.drafts.findOne.mockResolvedValue(d2);
    ctx2.subs.findOne.mockResolvedValue({
      ...activeSub(),
      paymentMethod: null,
    });
    await expect(ctx2.svc.confirmDraft(CUSTOMER, DRAFT_ID, {})).rejects.toThrow(
      'اختر طريقة الدفع',
    );
    expect(ctx2.commerce.createOrder).not.toHaveBeenCalled();
  });
  it('مسودة منتهية المهلة لا تؤكد أبدًا — تُعلَّم منتهية ويرجع 400', async () => {
    const ctx = makeService();
    const d = { ...pendingDraft(), expiresAt: new Date(Date.now() - 1000) };
    ctx.drafts.findOne.mockResolvedValue(d);
    await expect(
      ctx.svc.confirmDraft(CUSTOMER, DRAFT_ID, {
        paymentMethod: 'cash_on_delivery',
      }),
    ).rejects.toThrow('انتهت مهلة تأكيد المسودة');
    expect(d.status).toBe('expired');
    expect(ctx.commerce.createOrder).not.toHaveBeenCalled();
  });
  it('تأكيد ثانٍ لنفس المسودة مرفوض — طلب واحد فقط لكل مسودة', async () => {
    const ctx = makeService();
    const d = {
      ...pendingDraft(),
      status: 'confirmed',
      confirmedOrderId: 'order-1',
    };
    ctx.drafts.findOne.mockResolvedValue(d);
    await expect(
      ctx.svc.confirmDraft(CUSTOMER, DRAFT_ID, {
        paymentMethod: 'cash_on_delivery',
      }),
    ).rejects.toThrow('مؤكدة بالفعل');
    expect(ctx.commerce.createOrder).not.toHaveBeenCalled();
  });
  it('مسودة عميل آخر لا تؤكد (404 بلا كشف وجود) ولا تنشئ طلبًا', async () => {
    const ctx = makeService();
    ctx.drafts.findOne.mockResolvedValue({
      ...pendingDraft(),
      userId: 'cust-2',
    });
    await expect(
      ctx.svc.confirmDraft(CUSTOMER, DRAFT_ID, {
        paymentMethod: 'cash_on_delivery',
      }),
    ).rejects.toThrow('المسودة غير موجودة');
    expect(ctx.commerce.createOrder).not.toHaveBeenCalled();
  });
  it('الإلغاء يلغي الاشتراك والمسودات المعلقة معًا', async () => {
    const ctx = makeService();
    const sub = activeSub();
    ctx.subs.findOne.mockResolvedValue(sub);
    ctx.drafts.find.mockResolvedValue([{ ...pendingDraft() }]);
    ctx.vendors.findOne.mockResolvedValue(approvedVendor());
    const out = await ctx.svc.cancel(CUSTOMER, SUB_ID);
    expect(out.status).toBe('cancelled');
    expect(sub.status).toBe('cancelled');
    // workflow2: pending drafts cancel via conditional update.
    expect(ctx.drafts.update).toHaveBeenCalledWith(
      { id: DRAFT_ID, status: 'pending' },
      { status: 'cancelled' },
    );
  });
});

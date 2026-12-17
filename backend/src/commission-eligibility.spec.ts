// R1-D203/D301 + R1-D302 — بوابة استحقاق العمولة وفوترة شركة
// التوصيل المرتبطة بنشاط نقل. العقد: عمولة فقط على طلبات أونلاين
// الأقسام الستة + حجوزات تأجير السيارات؛ وعمولة أجرة توصيل الشركة
// المرتبطة تستحق مرة واحدة بلا اشتراك شركة مزدوج.
import {
  bookingCommissionEligible,
  commissionSnapshotFor,
  isOrderCategorySlug,
} from './commission';
import { PeopleService } from './people/people.module';

const empty = { find: jest.fn(() => Promise.resolve([])) };

type HistoryRow = Record<string, unknown>;
type CompanyRow = {
  id: string;
  name: string;
  vendorId: string | null;
  ownerUserId: string | null;
  revenueModel: string | null;
  subscriptionAmountMonthly: number;
  commissionPercent: number;
  isActive: boolean;
  createdAt: Date;
  _history: HistoryRow[];
};
type DeliveryRow = {
  id: string;
  orderId: string;
  courierId: string;
  fee: number;
  deliveredAt: Date;
};
type PaymentRow = Record<string, unknown>;

function peopleSvc(over: Record<string, unknown>) {
  const svc = Object.create(PeopleService.prototype) as PeopleService;
  Object.assign(svc, over);
  return svc;
}

describe('commissionSnapshotFor — بوابة الاستحقاق (R1-D301)', () => {
  const base = {
    model: 'commission',
    storedPercent: 20,
    commissionExplicit: true,
    globalPct: 10,
  };
  it('حجز تأجير سيارات مستحق بالنسبة المضبوطة', () => {
    expect(bookingCommissionEligible('rental')).toBe(true);
    expect(commissionSnapshotFor({ eligible: true, ...base })).toEqual({
      rate: 20,
      accrues: true,
    });
  });
  it('طبيب/ملعب/خدمة منزلية غير مستحقة مهما كانت النسبة', () => {
    for (const t of [
      'doctor',
      'field',
      'hall',
      'table',
      'lesson',
      'outings',
      null,
      undefined,
    ]) {
      expect(bookingCommissionEligible(t)).toBe(false);
    }
    expect(commissionSnapshotFor({ eligible: false, ...base })).toEqual({
      rate: 0,
      accrues: false,
    });
  });
  it('الأقسام الستة بس مستحقة لطلبات أونلاين', () => {
    for (const slug of [
      'restaurants',
      'fashion',
      'mobiles',
      'pharmacies',
      'supermarkets',
      'shops',
    ]) {
      expect(isOrderCategorySlug(slug)).toBe(true);
    }
    for (const slug of [
      'doctors',
      'home-services',
      'sports',
      'transport',
      'cars',
      'education',
      null,
    ]) {
      expect(isOrderCategorySlug(slug)).toBe(false);
    }
  });
  it('نموذج اشتراك فقط لا يستحق حتى في قسم مستحق', () => {
    expect(
      commissionSnapshotFor({ eligible: true, ...base, model: 'subscription' }),
    ).toEqual({ rate: 0, accrues: false });
  });
  it('فترة تجربة سارية: اللقطة صفر حتى في قسم مستحق وبنموذج عمولة', () => {
    expect(
      commissionSnapshotFor({ eligible: true, ...base, trialActive: true }),
    ).toEqual({ rate: 0, accrues: false });
    expect(
      commissionSnapshotFor({ eligible: true, ...base, trialActive: false }),
    ).toEqual({ rate: 20, accrues: true });
  });
});

describe('المستحقات — حجوزات غير مستحقة بلقطة قديمة خاطئة = 0 (R1-D203/D301)', () => {
  it('طبيب 300×10% ومنزلية 670×10% وملعب 200×20% = 0؛ تأجير 800×10% = 80؛ طلب محل = عمولته', async () => {
    const vendors = [
      {
        id: 'vdoc',
        ownerId: 'u1',
        nameAr: 'طبيب',
        categoryId: 'c-doc',
        revenueModel: 'commission',
        commissionPercent: 10,
        commissionExplicit: true,
      },
      {
        id: 'vhome',
        ownerId: 'u1',
        nameAr: 'منزلية',
        categoryId: 'c-home',
        revenueModel: 'both',
        commissionPercent: 10,
        commissionExplicit: true,
      },
      {
        id: 'vsport',
        ownerId: 'u1',
        nameAr: 'ملاعب',
        categoryId: 'c-sport',
        revenueModel: 'commission',
        commissionPercent: 20,
        commissionExplicit: true,
      },
      {
        id: 'vrent',
        ownerId: 'u1',
        nameAr: 'تأجير',
        categoryId: 'c-cars',
        revenueModel: 'both',
        commissionPercent: 10,
        commissionExplicit: true,
        carsKind: 'rental',
      },
      {
        id: 'vshop',
        ownerId: 'u1',
        nameAr: 'محل',
        categoryId: 'c-shops',
        revenueModel: 'commission',
        commissionPercent: 10,
        commissionExplicit: true,
      },
    ];
    const cats = [
      { id: 'c-doc', nameAr: 'أطباء', slug: 'doctors' },
      { id: 'c-home', nameAr: 'منزلية', slug: 'home-services' },
      { id: 'c-sport', nameAr: 'ملاعب', slug: 'sports' },
      { id: 'c-cars', nameAr: 'سيارات', slug: 'cars' },
      { id: 'c-shops', nameAr: 'محلات', slug: 'shops' },
    ];
    const paidBooking = (
      id: string,
      vendorId: string,
      amount: number,
      extra: object,
    ) => ({
      id,
      vendorId,
      status: 'completed',
      paymentMethod: 'instapay',
      paymentStatus: 'paid',
      totalPrice: amount,
      paidAmount: amount,
      paidOnlineAmount: amount,
      paidCashAmount: 0,
      commissionRateSnapshot: 10,
      commissionAccruesSnapshot: true,
      ...extra,
    });
    const bookings = [
      paidBooking('b1', 'vdoc', 300, {
        resourceType: 'doctor',
        resourceId: 'r1',
      }),
      paidBooking('b2', 'vhome', 670, { resourceType: null, resourceId: null }),
      paidBooking('b3', 'vsport', 200, {
        resourceType: 'field',
        resourceId: 'r3',
        commissionRateSnapshot: 20,
      }),
      paidBooking('b4', 'vrent', 800, {
        resourceType: 'rental',
        resourceId: 'r4',
      }),
    ];
    const orders = [
      {
        id: 'o1',
        vendorId: 'vshop',
        status: 'delivered',
        paymentMethod: 'instapay',
        paymentStatus: 'paid',
        total: 1000,
        subtotal: 1000,
        cashOnDeliveryFee: 0,
        commissionRateSnapshot: 10,
        commissionAccruesSnapshot: true,
      },
      // طلب قديم في قسم غير مستحق بلقطة خاطئة — لا يستحق.
      {
        id: 'o2',
        vendorId: 'vdoc',
        status: 'delivered',
        paymentMethod: 'instapay',
        paymentStatus: 'paid',
        total: 500,
        subtotal: 500,
        cashOnDeliveryFee: 0,
        commissionRateSnapshot: 10,
        commissionAccruesSnapshot: true,
      },
    ];
    const svc = peopleSvc({
      users: {
        find: jest.fn(() => Promise.resolve([{ id: 'u1', fullName: 'صاحب' }])),
      },
      vendors: {
        manager: {
          getRepository: (e: { name?: string }) => ({
            find: jest.fn(() =>
              Promise.resolve(
                e?.name === 'Order'
                  ? orders
                  : e?.name === 'Booking'
                    ? bookings
                    : e?.name === 'Category'
                      ? cats
                      : [],
              ),
            ),
          }),
        },
      },
      subs: empty,
      plans: empty,
      payments: empty,
      refunds: empty,
      walletLedger: empty,
      priceHistory: empty,
      appConfig: {
        findOne: jest.fn(() => Promise.resolve({ value: { percent: 10 } })),
      },
    });
    const rows = await svc.subscriptionSummariesBatch(
      vendors as never,
      null,
      null,
    );
    const byId = Object.fromEntries(rows.map((r) => [r.vendorId, r]));
    expect(byId.vdoc.commissionAccrued).toBe(0);
    expect(byId.vdoc.commissionOwed).toBe(0);
    expect(byId.vhome.commissionAccrued).toBe(0);
    expect(byId.vsport.commissionAccrued).toBe(0);
    expect(byId.vrent.commissionAccrued).toBe(80);
    expect(byId.vshop.commissionAccrued).toBe(100);
  });
});

// ---------- R1-D302: شركة مرتبطة بنشاط نقل ----------
const CID = '11111111-1111-4111-8111-111111111111';
const VID = '22222222-2222-4222-8222-222222222222';

function companySvc(
  company: CompanyRow,
  deliveries: DeliveryRow[] = [],
  payments: PaymentRow[] = [],
) {
  const history: HistoryRow[] = company._history ?? [];
  const svc = peopleSvc({
    companies: {
      findOne: jest.fn(() => Promise.resolve(company)),
      find: jest.fn(() => Promise.resolve([company])),
      save: jest.fn((c: CompanyRow) => Promise.resolve(c)),
      create: (x: unknown) => x,
    },
    companyRateHistory: {
      find: jest.fn(() => Promise.resolve(history)),
      save: jest.fn((h: HistoryRow) => {
        if (!history.includes(h)) history.push(h);
        return Promise.resolve(h);
      }),
      create: (x: unknown) => x,
    },
    couriers: {
      find: jest.fn(() =>
        Promise.resolve([
          { id: 'courier-1', userId: 'cu1', companyId: company.id },
          { id: 'courier-2', userId: 'cu2', companyId: company.id },
        ]),
      ),
      count: jest.fn(() => Promise.resolve(2)),
    },
    users: {
      find: jest.fn(() =>
        Promise.resolve([
          { id: 'cu1', fullName: 'مندوب أ' },
          { id: 'cu2', fullName: 'مندوب ب' },
        ]),
      ),
      findOne: jest.fn(() =>
        Promise.resolve({ id: 'admin', fullName: 'المالك' }),
      ),
    },
    deliveries: { find: jest.fn(() => Promise.resolve(deliveries)) },
    companyPayments: {
      find: jest.fn(() => Promise.resolve(payments)),
      findOne: jest.fn(() => Promise.resolve(null)),
      save: jest.fn((p: PaymentRow) => {
        payments.push(p);
        return Promise.resolve(p);
      }),
      create: (x: unknown) => x,
    },
    audit: {
      save: jest.fn((x: unknown) => Promise.resolve(x)),
      create: (x: unknown) => x,
    },
    // Sections audit: recording a company payment now notifies the owner.
    notifications: {
      save: jest.fn((x: unknown) => Promise.resolve(x)),
      create: (x: unknown) => x,
      find: jest.fn(() => Promise.resolve([])),
    },
    // Perm audit 2026-12-14: updateDeliveryCompany/getDeliveryCompanyBilling
    // now resolve the actor in DB (isManagerOf / assertOwnerOrGrantedForVendor),
    // so the fake ds must answer User findOne by id (admin vs stranger).
    ds: {
      getRepository: (e: { name?: string }) => ({
        find: jest.fn(() =>
          Promise.resolve(
            e?.name === 'Order'
              ? deliveries.map((d) => ({
                  id: d.orderId,
                  orderNumber: `DN-${d.orderId}`,
                }))
              : [],
          ),
        ),
        findOne: jest.fn((q: { where?: { id?: string } }) =>
          Promise.resolve(
            e?.name === 'User'
              ? {
                  id: q?.where?.id,
                  role: q?.where?.id === 'admin' ? 'admin' : 'customer',
                  status: 'active',
                }
              : null,
          ),
        ),
        count: jest.fn(() => Promise.resolve(0)),
      }),
    },
  });
  (
    svc as unknown as {
      assertOwner: (u: { id: string }) => Promise<void>;
    }
  ).assertOwner = jest.fn((u: { id: string }) => {
    if (u.id !== 'admin') return Promise.reject(new Error('forbidden'));

    return Promise.resolve();
  });
  return { svc, history, payments };
}

const linkedCompany = () => ({
  id: CID,
  name: 'شركة نقل',
  vendorId: VID,
  ownerUserId: 'company-owner',
  revenueModel: null,
  subscriptionAmountMonthly: 0,
  commissionPercent: 0,
  isActive: true,
  createdAt: new Date(),
  _history: [] as HistoryRow[],
});

describe('شركة توصيل مرتبطة بنشاط نقل (R1-D302)', () => {
  it('ضبط عمولة أجرة يعمل (لا 400) واشتراك شركة >0 مرفوض منعًا للازدواج', async () => {
    const company = linkedCompany();
    const { svc, history } = companySvc(company);
    const saved = await svc.updateDeliveryCompany(
      CID,
      { id: 'admin' } as never,
      {
        revenueModel: 'commission',
        subscriptionAmountMonthly: 0,
        commissionPercent: 10,
      } as never,
    );
    expect(saved.revenueModel).toBe('commission');
    expect(saved.commissionPercent).toBe(10);
    expect(history).toHaveLength(1);
    await expect(
      svc.updateDeliveryCompany(
        CID,
        { id: 'admin' } as never,
        {
          revenueModel: 'both',
          subscriptionAmountMonthly: 300,
          commissionPercent: 10,
        } as never,
      ),
    ).rejects.toThrow(/اشتراك النشاط/);
  });

  it('عمولة الأجرة تستحق على توصيلات متعددة مرة واحدة؛ صاحب الشركة يقرأ كشفها والغريب لا', async () => {
    const company = {
      ...linkedCompany(),
      revenueModel: 'commission',
      commissionPercent: 10,
    };
    const now = new Date();
    const deliveries = [
      {
        id: 'd1',
        orderId: 'o1',
        courierId: 'courier-1',
        fee: 15,
        deliveredAt: now,
      },
      {
        id: 'd2',
        orderId: 'o2',
        courierId: 'courier-2',
        fee: 25,
        deliveredAt: now,
      },
      {
        id: 'd3',
        orderId: 'o3',
        courierId: 'courier-1',
        fee: 40,
        deliveredAt: now,
      },
    ];
    const { svc } = companySvc(company, deliveries);
    const billing = await svc.getDeliveryCompanyBilling(
      CID,
      { id: 'admin' } as never,
      null,
      null,
    );
    expect(billing.billable).toBe(true);
    expect(billing.linkedToActivity).toBe(true);
    expect(billing.commission.totalAccrued).toBe(8); // 10% × (15+25+40)
    expect(billing.subscription.totalDue).toBe(0);
    expect(billing.totals.balance).toBe(8);
    const own = await svc.getDeliveryCompanyBilling(
      CID,
      { id: 'company-owner' } as never,
      null,
      null,
    );
    expect(own.commission.totalAccrued).toBe(8);
    await expect(
      svc.getDeliveryCompanyBilling(
        CID,
        { id: 'stranger' } as never,
        null,
        null,
      ),
    ).rejects.toThrow(/مالك المنصة/);
  });

  it('تسوية عمولة الأجرة بدفعة شركة تعمل؛ دفعة اشتراك شركة مرفوضة', async () => {
    const company = {
      ...linkedCompany(),
      revenueModel: 'commission',
      commissionPercent: 10,
    };
    const deliveries = [
      {
        id: 'd1',
        orderId: 'o1',
        courierId: 'courier-1',
        fee: 80,
        deliveredAt: new Date(),
      },
    ];
    const { svc, payments } = companySvc(company, deliveries);
    const pay = await svc.recordDeliveryCompanyPayment(
      CID,
      { id: 'admin' } as never,
      { kind: 'commission', amount: 8, method: 'cash' } as never,
    );
    expect(pay.amount).toBe(8);
    const billing = await svc.getDeliveryCompanyBilling(
      CID,
      { id: 'admin' } as never,
      null,
      null,
    );
    expect(billing.commission.balance).toBe(0);
    expect(payments).toHaveLength(1);
    await expect(
      svc.recordDeliveryCompanyPayment(
        CID,
        { id: 'admin' } as never,
        {
          kind: 'subscription',
          amount: 300,
          method: 'cash',
          periodStart: '2026-12-01',
        } as never,
      ),
    ).rejects.toThrow(/اشتراك النشاط/);
  });

  it('شركة مستقلة بلا نشاط تبقى تعمل باشتراكها كما كانت', async () => {
    const company = {
      id: CID,
      name: 'مستقلة',
      vendorId: null,
      ownerUserId: null,
      revenueModel: 'subscription',
      subscriptionAmountMonthly: 100,
      commissionPercent: 0,
      isActive: true,
      createdAt: new Date(),
      _history: [] as HistoryRow[],
    };
    const { svc } = companySvc(company);
    const billing = await svc.getDeliveryCompanyBilling(
      CID,
      { id: 'admin' } as never,
      null,
      null,
    );
    expect(billing.billable).toBe(true);
    expect(billing.subscription.totalDue).toBe(100);
    const saved = await svc.updateDeliveryCompany(
      CID,
      { id: 'admin' } as never,
      {
        revenueModel: 'both',
        subscriptionAmountMonthly: 150,
        commissionPercent: 5,
      } as never,
    );
    expect(saved.subscriptionAmountMonthly).toBe(150);
  });
});

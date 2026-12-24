// تدقيق صحة أرقام التقارير المالية (2026-12-10): سيناريو بمبالغ
// معروفة على ستاك تجريبي أظهر أرقامًا لا تطابق القاعدة — الاختبارات
// هنا تثبت الإصلاحات بمستودعات وهمية بلا قاعدة بيانات:
//  1) الدفتر/التدفق: كاش في الموقع + كاش حجوزات + شركات توصيل.
//  2) حساب التاجر: الاسترداد الجزئي لا يُخصم مرتين.
//  3) العمولة المستحقة (people): لقطة + نسبة عامة + تأجير سيارات.
//  4) كشف العمولة الشهري: لا تكرار للرصيد كل شهر.
//  5) عمولة الموظف على المحصّل فعلًا بس.
import { FinanceService } from './finance.module';
import { PeopleService } from '../people/people.module';
import { employeeOrderCollected } from '../employee-commission';
import type { AuthedUser } from '../common';

const owner = { id: 'owner-1', role: 'admin' } as AuthedUser;
const qbStub = () => {
  const qb: Record<string, unknown> = {};
  for (const m of [
    'innerJoin',
    'leftJoin',
    'select',
    'addSelect',
    'where',
    'andWhere',
    'groupBy',
    'addGroupBy',
    'orderBy',
    'addOrderBy',
  ])
    qb[m] = () => qb;
  qb.getRawMany = () => Promise.resolve([]);
  qb.getMany = () => Promise.resolve([]);
  return qb;
};
const empty = {
  find: jest.fn(() => Promise.resolve([])),
  createQueryBuilder: jest.fn(() => qbStub()),
};

function financeSvc(over: Record<string, unknown>) {
  const svc = Object.create(FinanceService.prototype) as FinanceService;
  Object.assign(svc, {
    users: {
      findOne: jest.fn(() => Promise.resolve({ id: 'owner-1', role: 'admin' })),
      find: jest.fn(() => Promise.resolve([])),
    },
    receipts: empty,
    orders: empty,
    bookings: empty,
    subPayments: empty,
    vendors: empty,
    adPayments: empty,
    ads: empty,
    refunds: empty,
    deliveries: empty,
    costs: empty,
    expenseCats: empty,
    companyPayments: empty,
    companies: empty,
    couriers: empty,
    ...over,
  });
  return svc;
}

describe('الدفتر — تحصيلات كاش كانت غائبة (تدقيق 2026-12-10)', () => {
  it('cash_on_site + كاش حجز + اشتراك/عمولة شركة توصيل كلها داخل', async () => {
    const at = new Date('2026-12-06T10:00:00+02:00');
    const svc = financeSvc({
      orders: {
        find: jest.fn(
          (q: {
            where:
              { paymentMethod?: string } | Array<{ paymentMethod?: string }>;
          }) => {
            const wheres = Array.isArray(q.where) ? q.where : [q.where];
            if (wheres.some((w) => w.paymentMethod === 'cash_on_site')) {
              return Promise.resolve([
                {
                  id: 'o1',
                  vendorId: 'v1',
                  orderNumber: 'A2',
                  total: 450,
                  updatedAt: at,
                },
              ]);
            }
            return Promise.resolve([]);
          },
        ),
      },
      bookings: {
        find: jest.fn(() =>
          Promise.resolve([
            {
              id: 'b1',
              vendorId: 'v2',
              bookingNumber: 'D2',
              paidCashAmount: 600,
              status: 'completed',
              paidAt: at,
              balancePaidAt: null,
              createdAt: at,
            },
            {
              id: 'b2',
              vendorId: 'v2',
              bookingNumber: 'DX',
              paidCashAmount: 0,
              status: 'completed',
              paidAt: at,
              balancePaidAt: null,
              createdAt: at,
            },
          ]),
        ),
      },
      companyPayments: {
        find: jest.fn(() =>
          Promise.resolve([
            {
              id: 'cp1',
              companyId: 'c1',
              kind: 'subscription',
              amount: 120,
              paidAt: at,
            },
            {
              id: 'cp2',
              companyId: 'c1',
              kind: 'commission',
              amount: 70,
              paidAt: at,
            },
          ]),
        ),
      },
      companies: {
        find: jest.fn(() =>
          Promise.resolve([{ id: 'c1', name: 'شركة توصيل' }]),
        ),
      },
    });
    const led = await svc.ledger(owner, {
      from: '2026-12-01',
      to: '2026-12-31',
    });
    const byKind = (k: string) =>
      led.items.filter((r) => r.kind === k).reduce((a, r) => a + r.amount, 0);
    expect(
      led.items.reduce((a, r) => a + (r.direction === 'in' ? r.amount : 0), 0),
    ).toBe(450 + 600 + 120 + 70);
    expect(byKind('order')).toBe(1050);
    expect(byKind('subscription')).toBe(120);
    expect(byKind('commission')).toBe(70);
  });
});

describe('حساب التاجر — الاسترداد الجزئي مرة واحدة (تدقيق 2026-12-10)', () => {
  it('طلب 1000 قُلّ إلى 750 ومسترد 250: مبيعات 1000 ورصيد بعد خصم واحد', async () => {
    const svc = financeSvc({
      vendors: {
        find: jest.fn(() => Promise.resolve([{ id: 'v1', nameAr: 'تاجر' }])),
        findOne: jest.fn(() => Promise.resolve({ id: 'v1', nameAr: 'تاجر' })),
      },
      resources: empty,
      orders: {
        find: jest.fn(() =>
          Promise.resolve([
            {
              id: 'o1',
              vendorId: 'v1',
              status: 'delivered',
              paymentMethod: 'instapay',
              paymentStatus: 'paid',
              total: 750,
              subtotal: 750,
              cashOnDeliveryFee: 0,
            },
          ]),
        ),
      },
      refunds: {
        createQueryBuilder: jest.fn(() => {
          type Qb = {
            select: () => Qb;
            where: () => Qb;
            andWhere: () => Qb;
            orderBy: () => Qb;
            getMany: () => Promise<Array<Record<string, unknown>>>;
          };
          const qb: Qb = {
            select: () => qb,
            where: () => qb,
            andWhere: () => qb,
            orderBy: () => qb,
            getMany: () =>
              Promise.resolve([
                {
                  kind: 'order',
                  orderId: 'o1',
                  vendorId: 'v1',
                  amount: 250,
                  originalTotal: 1000,
                  reviewedAt: new Date(),
                  createdAt: new Date(),
                  status: 'approved',
                },
              ]),
          };
          return qb;
        }),
      },
    });
    const acc = await svc.vendorAccount(owner, { vendorId: 'v1' });
    expect(acc.vendors[0].sales).toBe(1000);
    expect(acc.vendors[0].returns).toBe(250);
    expect(acc.vendors[0].accountBalance).toBe(750);
  });
});

describe('عمولة الموظف على المحصّل بس (تدقيق 2026-12-10)', () => {
  it('مؤكد غير مدفوع وCOD قبل التسليم صفر؛ المدفوع والمسلَّم والجزئي بلقطته', () => {
    expect(
      employeeOrderCollected({
        status: 'confirmed',
        paymentMethod: 'instapay',
        paymentStatus: 'receipt_submitted',
        total: 1000,
      }),
    ).toBe(0);
    expect(
      employeeOrderCollected({
        status: 'confirmed',
        paymentMethod: 'cash_on_delivery',
        paymentStatus: 'pending_cod',
        total: 800,
      }),
    ).toBe(0);
    expect(
      employeeOrderCollected({
        status: 'delivered',
        paymentMethod: 'cash_on_delivery',
        paymentStatus: 'pending_cod',
        total: 800,
      }),
    ).toBe(800);
    expect(
      employeeOrderCollected({
        status: 'delivered',
        paymentMethod: 'instapay',
        paymentStatus: 'paid',
        total: 750,
        originalTotal: 1000,
      }),
    ).toBe(1000);
  });
});

function peopleSvc(over: Record<string, unknown>) {
  const svc = Object.create(PeopleService.prototype) as PeopleService;
  Object.assign(svc, over);
  return svc;
}

describe('العمولة المستحقة — لقطة/عامة/تأجير (تدقيق 2026-12-10)', () => {
  it('accrued يطابق finance/report: س لقطة 5%، ف عامة 10%، د تأجير حجوزات', async () => {
    const vendors = [
      {
        id: 'vs',
        ownerId: 'u1',
        nameAr: 'س',
        categoryId: 'cat',
        revenueModel: 'commission',
        commissionPercent: 20,
        commissionExplicit: true,
      },
      {
        id: 'vf',
        ownerId: 'u1',
        nameAr: 'ف',
        categoryId: 'cat',
        revenueModel: 'commission',
        commissionPercent: 0,
        commissionExplicit: false,
      },
      {
        id: 'vd',
        ownerId: 'u1',
        nameAr: 'د',
        categoryId: 'cat',
        revenueModel: 'both',
        commissionPercent: 10,
        commissionExplicit: true,
        carsKind: 'rental',
      },
    ];
    const orders = [
      {
        id: 'o1',
        vendorId: 'vs',
        status: 'delivered',
        paymentMethod: 'instapay',
        paymentStatus: 'paid',
        total: 1000,
        subtotal: 1000,
        cashOnDeliveryFee: 0,
        commissionRateSnapshot: 5,
        commissionAccruesSnapshot: true,
      },
      {
        id: 'o2',
        vendorId: 'vf',
        status: 'delivered',
        paymentMethod: 'instapay',
        paymentStatus: 'paid',
        total: 1000,
        subtotal: 1000,
        cashOnDeliveryFee: 0,
        commissionRateSnapshot: 10,
        commissionAccruesSnapshot: true,
      },
    ];
    const bookings = [
      {
        id: 'b1',
        vendorId: 'vd',
        resourceType: 'rental',
        status: 'completed',
        paymentMethod: 'instapay',
        paymentStatus: 'paid',
        totalPrice: 1000,
        paidAmount: 1000,
        paidOnlineAmount: 1000,
        paidCashAmount: 0,
        commissionRateSnapshot: 10,
        commissionAccruesSnapshot: true,
      },
      {
        id: 'b2',
        vendorId: 'vd',
        resourceType: 'rental',
        status: 'completed',
        paymentMethod: 'cash_on_delivery',
        paymentStatus: 'paid',
        totalPrice: 600,
        paidAmount: 600,
        paidOnlineAmount: 0,
        paidCashAmount: 600,
        commissionRateSnapshot: 10,
        commissionAccruesSnapshot: true,
      },
      {
        id: 'b3',
        vendorId: 'vd',
        resourceType: 'rental',
        status: 'confirmed',
        paymentMethod: 'instapay',
        paymentStatus: 'partially_paid',
        totalPrice: 900,
        paidAmount: 300,
        paidOnlineAmount: 300,
        paidCashAmount: 0,
        balanceMethod: 'cash_on_delivery',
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
                    : [{ id: 'cat', nameAr: 'قسم', slug: 'shops' }],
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
    expect(byId.vs.commissionAccrued).toBe(50);
    expect(byId.vs.commissionOwed).toBe(50);
    expect(byId.vf.commissionAccrued).toBe(100);
    expect(byId.vf.commissionPercent).toBe(10);
    expect(byId.vd.commissionAccrued).toBe(190);
    expect(byId.vd.commissionOwed).toBe(190);
  });
});

describe('كشف العمولة الشهري — لا تكرار (تدقيق 2026-12-10)', () => {
  it('الشهر الثاني بلا مبلغ جديد لا ينشئ كشفًا مكررًا؛ والجديد بس يُكشَّف', async () => {
    type Statement = {
      id: string;
      paidAmount: number;
      status: string;
      vendorId: string;
      period: string;
      amount: number;
    };
    const statements: Statement[] = [];
    let owed = 610;
    const commissionStatements = {
      find: jest.fn((_q?: unknown) => {
        void _q;
        return Promise.resolve(
          statements.filter(
            (s) => s.status === 'pending' || s.status === 'partial',
          ),
        );
      }),
      findOne: jest.fn(
        ({ where }: { where: { vendorId: string; period: string } }) =>
          Promise.resolve(
            statements.find(
              (s) => s.vendorId === where.vendorId && s.period === where.period,
            ) ?? null,
          ),
      ),
      create: (x: Omit<Statement, 'id' | 'paidAmount' | 'status'>) => ({
        id: `st-${statements.length + 1}`,
        paidAmount: 0,
        status: 'pending',
        ...x,
      }),
      save: jest.fn((x: Statement) => {
        statements.push(x);
        return Promise.resolve(x);
      }),
    };
    const svc = peopleSvc({
      vendors: {
        find: jest.fn(() =>
          Promise.resolve([
            {
              id: 'v1',
              nameAr: 'تاجر',
              ownerId: 'u1',
              revenueModel: 'both',
              status: 'approved',
            },
          ]),
        ),
      },
      commissionStatements,
      // R3-D122/D205: settlement create now runs inside a ds
      // transaction under a per-vendor advisory lock — the mock
      // manager delegates to the same in-memory statement store.
      ds: {
        transaction: jest.fn((cb: (mgr: unknown) => Promise<unknown>) =>
          Promise.resolve(
            cb({
              query: jest.fn(() => Promise.resolve([])),
              find: (_e: unknown, q: unknown) => commissionStatements.find(q),
              findOne: (
                _e: unknown,
                q: { where: { vendorId: string; period: string } },
              ) => commissionStatements.findOne(q),
              create: (
                _e: unknown,
                x: Omit<Statement, 'id' | 'paidAmount' | 'status'>,
              ) => commissionStatements.create(x),
              save: (x: Statement) => commissionStatements.save(x),
            }),
          ),
        ),
      },
      audit: {
        create: (x: Record<string, unknown>) => x,
        save: jest.fn(() => Promise.resolve({})),
      },
      notify: jest.fn(() => Promise.resolve({})),
      notifyTeamPaymentsView: jest.fn(() => Promise.resolve({})),
      // R4-D423 دلتا: كتابة علامة آخر فترة مسوّاة لم تعد أفضل-جهد
      // صامتة — التشغيل الصريح لفترة منتهية يكتبها فعلًا.
      config: {
        findOne: jest.fn(() => Promise.resolve(null)),
        create: (x: Record<string, unknown>) => x,
        save: jest.fn((x: Record<string, unknown>) => Promise.resolve(x)),
      },
    });
    (
      svc as unknown as {
        subscriptionSummariesBatch: () => Promise<
          Array<{ commissionOwed: number }>
        >;
      }
    ).subscriptionSummariesBatch = jest.fn(() =>
      Promise.resolve([{ commissionOwed: owed }]),
    );
    const nov = await svc.runMonthlyCommissionSettlement('2026-11');
    expect(nov.created).toBe(1);
    expect(statements[0].amount).toBe(610);
    // شهر تانٍ والمستحق زي ما هو (لسه ما دفعش): لا كشف مكرر.
    const dec = await svc.runMonthlyCommissionSettlement('2026-12');
    expect(dec.created).toBe(0);
    expect(statements).toHaveLength(1);
    // مبيعات جديدة زوّدت المستحق 90: كشف يناير بـ90 بس.
    owed = 700;
    const jan = await svc.runMonthlyCommissionSettlement('2027-01');
    expect(jan.created).toBe(1);
    expect(statements[1].amount).toBe(90);
  });
});

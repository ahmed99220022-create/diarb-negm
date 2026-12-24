// إصلاحات تقارير مالية (تدقيق 2026-12-11): ثمانية عيوب بأرقام معروفة
// بمستودعات وهمية بلا قاعدة بيانات:
//  1) الربح كان يحسب مال التاجر (paid) إيراد منصة.
//  2) استرداد عبر فترتين يختفي من التقرير.
//  3) مدفوع الحجز يصفر عند إيصال الباقي ويختفي من المستحقات.
//  4) فلتر شخص المالك يطرح تكاليف المنصة كلها.
//  5) مستحقات COD تنقص طلبات المجموعة.
//  6) توقع التدفق يخترع اشتراكًا لعمولة-فقط.
//  7) حدود UTC بدل القاهرة في عمولة الموظفين.
//  8) أجور توصيل شركة نصية بلا companyId تختفي من الإجماليات.
import { FinanceService } from './finance.module';
import { OpsService } from '../ops/ops.module';
import { bookingMoney, computeTotals } from './finance-buckets';
import { dueSubscriptions } from './budget-cashflow';
import { bookingInstallmentBalance } from './budget-receivables';
import type { AuthedUser } from '../common';

const owner = { id: 'owner-1', role: 'admin' } as AuthedUser;

/** مستودع وهمي: find/findOne بمساواة الحقول + Between/In من TypeORM. */
type Row = Record<string, unknown>;
type Where = Row | Row[] | null | undefined;
function cmpVal(a: unknown, b: unknown): number {
  if (a instanceof Date || b instanceof Date) {
    return (
      new Date(a as string | Date).getTime() -
      new Date(b as string | Date).getTime()
    );
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const sa = typeof a === 'string' ? a : '';
  const sb = typeof b === 'string' ? b : '';
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}
function matchWhere(row: Row, where: Where): boolean {
  if (!where) return true;
  if (Array.isArray(where)) return where.some((w) => matchWhere(row, w));
  return Object.entries(where).every(([k, v]) => {
    const op =
      v && typeof v === 'object'
        ? (v as {
            type?: string;
            _type?: string;
            value?: unknown;
            _value?: unknown;
          })
        : null;
    const type = op?.type ?? op?._type;
    const val = op?.value ?? op?._value;
    if (type === 'between') {
      const bounds = val as unknown[];
      return cmpVal(row[k], bounds[0]) >= 0 && cmpVal(row[k], bounds[1]) <= 0;
    }
    if (type === 'in') return (val as unknown[]).includes(row[k]);
    return row[k] === v;
  });
}
function repo(rows: Row[]) {
  return {
    find: jest.fn((q: { where?: Where } = {}) =>
      Promise.resolve(rows.filter((r) => matchWhere(r, q?.where))),
    ),
    findOne: jest.fn((q: { where?: Where } = {}) =>
      Promise.resolve(rows.find((r) => matchWhere(r, q?.where)) ?? null),
    ),
  };
}
function qbRepo(rows: Row[]) {
  return {
    ...repo(rows),
    createQueryBuilder: jest.fn(() => {
      const params: Record<string, unknown> = {};
      type Qb = {
        select: () => Qb;
        leftJoin: () => Qb;
        orderBy: () => Qb;
        take: () => Qb;
        skip: () => Qb;
        where: (sql: string, p?: Record<string, unknown>) => Qb;
        andWhere: (sql: string, p?: Record<string, unknown>) => Qb;
        getMany: () => Promise<Row[]>;
      };
      const qb: Qb = {
        select: () => qb,
        leftJoin: () => qb,
        orderBy: () => qb,
        take: () => qb,
        skip: () => qb,
        where: (_sql: string, p?: Record<string, unknown>) => {
          Object.assign(params, p ?? {});
          return qb;
        },
        andWhere: (_sql: string, p?: Record<string, unknown>) => {
          Object.assign(params, p ?? {});
          return qb;
        },
        getMany: () =>
          Promise.resolve(
            rows.filter((r) => {
              // approvedRefundMap pushes status/vendor/date into SQL.
              const at = r.reviewedAt ?? r.createdAt;
              const atMs =
                at instanceof Date
                  ? at.getTime()
                  : typeof at === 'string'
                    ? Date.parse(at)
                    : NaN;
              return (
                (!params.from ||
                  (typeof r.date === 'string' ? r.date : '') >=
                    (params.from as string)) &&
                (!params.to ||
                  (typeof r.date === 'string' ? r.date : '') <=
                    (params.to as string)) &&
                (!Array.isArray(params.st) ||
                  (params.st as unknown[]).includes(r.status)) &&
                (!Array.isArray(params.vids) ||
                  (params.vids as unknown[]).includes(r.vendorId)) &&
                (!(params.start instanceof Date) ||
                  atMs >= params.start.getTime()) &&
                (!(params.end instanceof Date) || atMs <= params.end.getTime())
              );
            }),
          ),
      };
      return qb;
    }),
  };
}
const empty = repo([]);

function financeSvc(over: Record<string, unknown>) {
  const svc = Object.create(FinanceService.prototype) as FinanceService;
  Object.assign(svc, {
    users: repo([{ id: 'owner-1', role: 'admin', fullName: 'المالك' }]),
    config: {
      findOne: jest.fn(() => Promise.resolve({ value: { percent: 10 } })),
    },
    orders: empty,
    orderItems: empty,
    bookings: empty,
    resources: empty,
    products: empty,
    refunds: qbRepo([]),
    receipts: empty,
    subPayments: empty,
    vendors: empty,
    categories: empty,
    adPayments: empty,
    ads: empty,
    costs: qbRepo([]),
    expenseCats: empty,
    companyPayments: empty,
    companies: empty,
    couriers: empty,
    deliveries: empty,
    empCommRates: empty,
    subscriptions: empty,
    plans: empty,
    priceHistory: empty,
    settlements: empty,
    employees: empty,
    audit: qbRepo([]),
    ds: {
      query: jest.fn(() => Promise.resolve([])),
      // receivables reads VendorTermsHistory via ds.getRepository
      // (terms-history allocation, 2026-12-21); empty history here.
      getRepository: () => ({ find: () => Promise.resolve([]) }),
    },
    ...over,
  });
  return svc;
}

describe('1) ربح المنصة = عمولة+اشتراك+إعلانات فقط', () => {
  it('مدفوع 10000 مال تاجر وعمولة 1000: الربح 1000 لا 10000', () => {
    const t = computeTotals({
      lines: [
        {
          paid: 10000,
          supplied: 10000,
          hold: 0,
          refunded: 2000,
          commission: 1000,
          gross: 10000,
          netSales: 8000,
        },
      ],
      buckets: ['sold'],
      subscription: 300,
      adRevenue: 200,
      costs: 100,
      employeeCommission: 50,
    });
    expect(t.platformRevenue).toBe(1500);
    expect(t.profit).toBe(1000 + 300 + 200 - 100 - 50);
  });
});

describe('3) إيصال الباقي لا يصفّر العربون', () => {
  it('bookingMoney: عربون 50 من 200 وإيصال باقٍ مقدَّم: paid=50 hold=150', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'receipt_submitted',
      totalPrice: 200,
      paidAmount: 50,
      approvedRefundAmount: 0,
      paymentMethod: 'instapay',
      paidOnlineAmount: 50,
      paidCashAmount: 0,
    });
    expect(m.paid).toBe(50);
    expect(m.hold).toBe(150);
    expect(m.netSales).toBe(50);
  });
  it('bookingInstallmentBalance: الباقي مستحق أثناء انتظار تأكيد الإيصال', () => {
    const item = bookingInstallmentBalance({
      id: 'b1',
      bookingNumber: 'BK-1',
      vendorId: V1,
      vendorName: 'تاجر',
      customerId: 'u1',
      customerName: 'عميل',
      totalPrice: 200,
      paidAmount: 50,
      date: '2026-12-20',
      status: 'confirmed',
      paymentStatus: 'receipt_submitted',
      today: '2026-12-11',
    });
    expect(item?.amount).toBe(150);
  });
});

describe('6) توقع التدفق لا يخترع اشتراك عمولة-فقط', () => {
  it('dueSubscriptions يستبعد revenueModel=commission ويبقي both/subscription', () => {
    const base = { endsAt: '2026-12-20', status: 'active', priceMonthly: 500 };
    const due = dueSubscriptions(
      [
        {
          ...base,
          vendorId: 'vc',
          vendorName: 'عمولة فقط',
          revenueModel: 'commission',
        },
        {
          ...base,
          vendorId: 'vb',
          vendorName: 'الاثنان',
          revenueModel: 'both',
        },
        {
          ...base,
          vendorId: 'vs',
          vendorName: 'اشتراك',
          revenueModel: 'subscription',
        },
      ],
      '2026-12-11',
      30,
    );
    expect(due.map((d) => d.vendorId).sort()).toEqual(['vb', 'vs']);
  });
});

const V1 = '11111111-1111-4111-8111-111111111111';
const vendorV1 = {
  id: V1,
  nameAr: 'تاجر',
  categoryId: 'cat1',
  revenueModel: 'commission',
  commissionPercent: 10,
  commissionExplicit: true,
  status: 'approved',
  recruitedByEmployeeId: null,
};
const orderNov = {
  id: 'o1',
  orderNumber: 'DN-1',
  vendorId: V1,
  userId: 'u1',
  status: 'delivered',
  paymentMethod: 'instapay',
  paymentStatus: 'paid',
  total: 1000,
  subtotal: 1000,
  cashOnDeliveryFee: 0,
  discount: 0,
  commissionRateSnapshot: 10,
  commissionAccruesSnapshot: true,
  createdAt: new Date('2026-11-15T10:00:00+02:00'),
};
function reportSvc() {
  return financeSvc({
    users: repo([
      { id: 'owner-1', role: 'admin', fullName: 'المالك' },
      { id: 'u1', role: 'customer', fullName: 'عميل', phone: '01000000001' },
    ]),
    vendors: repo([vendorV1]),
    categories: repo([{ id: 'cat1', slug: 'shops' }]),
    orders: repo([orderNov]),
    refunds: qbRepo([
      {
        id: 'r1',
        kind: 'order',
        orderId: 'o1',
        bookingId: null,
        vendorId: V1,
        userId: 'u1',
        amount: 400,
        originalTotal: 1000,
        status: 'approved',
        reviewedAt: new Date('2026-12-10T10:00:00+02:00'),
        createdAt: new Date('2026-12-09T10:00:00+02:00'),
      },
    ]),
    costs: qbRepo([
      {
        id: 'c1',
        label: 'استضافة',
        amount: 500,
        date: '2026-12-05',
        categoryId: null,
      },
    ]),
  });
}

describe('2) استرداد عبر فترتين + 4) تكاليف فلتر الشخص', () => {
  it('ديسمبر: سطر استرداد 400 بعمولة سالبة 40، بلا إعادة عدّ المدفوع', async () => {
    const rep = await reportSvc().report(owner, {
      from: '2026-12-01',
      to: '2026-12-31',
    });
    const refundLine = rep.lines.find((l) => l.no === 'DN-1');
    if (!refundLine) throw new Error('refund line DN-1 missing');
    expect(refundLine.paid).toBe(0);
    expect(refundLine.refunded).toBe(400);
    expect(refundLine.commission).toBe(-40);
    expect(refundLine.netSales).toBe(-400);
    expect(rep.totals.refunded).toBe(400);
    expect(rep.totals.costs).toBe(500);
    expect(rep.totals.profit).toBe(-40 - 500);
  });
  it('نوفمبر: البيع كاملًا بعمولته، والاسترداد اللاحق لا يرجع بأثر رجعي', async () => {
    const rep = await reportSvc().report(owner, {
      from: '2026-11-01',
      to: '2026-11-30',
    });
    expect(rep.totals.paid).toBe(1000);
    expect(rep.totals.refunded).toBe(0);
    expect(rep.totals.commission).toBe(100);
    expect(rep.totals.costs).toBe(0);
    expect(rep.totals.profit).toBe(100);
  });
  it('فلتر تاجر واحد: تكاليف المنصة 500 لا تُطرح من ربحه', async () => {
    const rep = await reportSvc().report(owner, {
      from: '2026-12-01',
      to: '2026-12-31',
      personType: 'vendor',
      personId: V1,
    });
    expect(rep.totals.costs).toBe(0);
    expect(rep.totals.profit).toBe(-40);
  });
});

describe('5) مستحقات COD تشمل طلبات المجموعة + 3) باقي إيصال الباقي', () => {
  it('طلبا مجموعة بتوصيلة واحدة + حجز إيصال باقٍ: الكل في المستحقات', async () => {
    const svc = financeSvc({
      vendors: repo([vendorV1]),
      users: repo([
        { id: 'owner-1', role: 'admin', fullName: 'المالك' },
        { id: 'u1', role: 'customer', fullName: 'عميل' },
        { id: 'uc', role: 'courier', fullName: 'مندوب' },
      ]),
      bookings: repo([
        {
          id: 'b1',
          bookingNumber: 'BK-1',
          vendorId: V1,
          resourceId: null,
          userId: 'u1',
          totalPrice: 200,
          paidAmount: 50,
          date: '2026-12-20',
          status: 'confirmed',
          paymentStatus: 'receipt_submitted',
        },
      ]),
      orders: repo([
        {
          id: 'o1',
          orderNumber: 'DN-1',
          vendorId: V1,
          total: 300,
          status: 'delivered',
          paymentStatus: 'pending_cod',
          paymentMethod: 'cash_on_delivery',
        },
        {
          id: 'o2',
          orderNumber: 'DN-2',
          vendorId: V1,
          total: 200,
          status: 'delivered',
          paymentStatus: 'pending_cod',
          paymentMethod: 'cash_on_delivery',
        },
      ]),
      deliveries: repo([
        {
          id: 'd1',
          orderId: 'o1',
          groupOrderIds: ['o1', 'o2'],
          courierId: 'c1',
          status: 'delivered',
          deliveredAt: new Date('2026-12-10T10:00:00+02:00'),
          fee: 30,
        },
      ]),
      couriers: repo([
        { id: 'c1', userId: 'uc', companyId: null, company: 'شركة النور' },
      ]),
    });
    const rec = await svc.receivables(owner);
    const byId = Object.fromEntries(
      rec.dueToUs.items.map((i) => [i.id, i.amount]),
    );
    expect(byId['cod:o1']).toBe(300);
    expect(byId['cod:o2']).toBe(200);
    expect(byId['inst:b1']).toBe(150);
  });
});

describe('8) أجور شركة نصية بلا companyId', () => {
  function deliverySvc() {
    const at = new Date('2026-12-10T10:00:00+02:00');
    return financeSvc({
      companies: repo([
        { id: 'co1', name: 'شركة النور', vendorId: V1, ownerUserId: null },
      ]),
      couriers: repo([
        { id: 'c1', userId: 'u1', companyId: null, company: 'النور' },
        { id: 'c2', userId: 'u2', companyId: null, company: 'شركة البراق' },
        { id: 'c3', userId: 'u3', companyId: null, company: null },
      ]),
      users: repo([
        { id: 'u1', fullName: 'أ' },
        { id: 'u2', fullName: 'ب' },
        { id: 'u3', fullName: 'ج' },
      ]),
      deliveries: repo([
        {
          id: 'd1',
          orderId: 'o1',
          groupOrderIds: ['o1'],
          courierId: 'c1',
          status: 'delivered',
          deliveredAt: at,
          fee: 50,
        },
        {
          id: 'd2',
          orderId: 'o2',
          groupOrderIds: ['o2'],
          courierId: 'c2',
          status: 'delivered',
          deliveredAt: at,
          fee: 70,
        },
        {
          id: 'd3',
          orderId: 'o3',
          groupOrderIds: ['o3'],
          courierId: 'c3',
          status: 'delivered',
          deliveredAt: at,
          fee: 30,
        },
      ]),
      orders: repo(
        ['o1', 'o2', 'o3'].map((id) => ({
          id,
          orderNumber: id,
          vendorId: V1,
          total: 100,
          paymentStatus: 'paid',
        })),
      ),
    });
  }
  it('المالك: النصية المطابقة تدخل شركتها، وغير المطابقة قسمها، والإجمالي كامل', async () => {
    const svc = deliverySvc() as unknown as {
      deliveryWorkSection: (
        scope: {
          kind: string;
          vendorIds: string[] | null;
          customerId: null;
          courierId: null;
          isOwnerLike: boolean;
        },
        range: { from: null; to: null },
      ) => Promise<{
        totals: {
          feesEarned: number;
          companyFees: number;
          freelanceFees: number;
        };
        companies: Array<{
          companyId: string | null;
          couriers: Array<{ courierId: string }>;
        }>;
      }>;
    };
    const section = await svc.deliveryWorkSection(
      {
        kind: 'all',
        vendorIds: null,
        customerId: null,
        courierId: null,
        isOwnerLike: true,
      },
      { from: null, to: null },
    );
    expect(section.totals.feesEarned).toBe(150);
    expect(section.totals.companyFees).toBe(120);
    expect(section.totals.freelanceFees).toBe(30);
    const noor = section.companies.find((c) => c.companyId === 'co1');
    expect(noor?.couriers.map((r) => r.courierId)).toEqual(['c1']);
    const baraq = section.companies.find((c) => c.companyId === null);
    expect(baraq?.couriers.map((r) => r.courierId)).toEqual(['c2']);
  });
  it('التاجر صاحب الشركة: مندوبها النصي يظهر في تقريره', async () => {
    const svc = deliverySvc() as unknown as {
      deliveryWorkSection: (
        scope: {
          kind: string;
          vendorIds: string[] | null;
          customerId: null;
          courierId: null;
          isOwnerLike: boolean;
        },
        range: { from: null; to: null },
      ) => Promise<{
        totals: {
          feesEarned: number;
          companyFees: number;
          freelanceFees: number;
        };
        companies: Array<{
          companyId: string | null;
          couriers: Array<{ courierId: string }>;
        }>;
      }>;
    };
    const section = await svc.deliveryWorkSection(
      {
        kind: 'vendor',
        vendorIds: [V1],
        customerId: null,
        courierId: null,
        isOwnerLike: false,
      },
      { from: null, to: null },
    );
    expect(section.totals.feesEarned).toBe(50);
    expect(section.companies[0].couriers.map((r) => r.courierId)).toEqual([
      'c1',
    ]);
  });
});

describe('7) عمولة الموظفين بحدود القاهرة لا UTC', () => {
  it('طلب 01:00 القاهرة أول ديسمبر و23:30 آخره داخلان، و00:30 يناير خارج', async () => {
    const svc = Object.create(OpsService.prototype) as OpsService;
    const mkOrder = (id: string, total: number, at: string) => ({
      id,
      vendorId: V1,
      status: 'delivered',
      paymentMethod: 'instapay',
      paymentStatus: 'paid',
      total,
      subtotal: total,
      cashOnDeliveryFee: 0,
      createdAt: new Date(at),
    });
    Object.assign(svc, {
      users: repo([
        { id: 'owner-1', role: 'admin', fullName: 'المالك' },
        { id: 'ue', role: 'employee', fullName: 'موظف' },
      ]),
      employees: repo([
        {
          id: 'emp1',
          userId: 'ue',
          jobTitle: 'مسؤول',
          accountStatus: 'active',
        },
      ]),
      vendors: repo([
        { id: V1, nameAr: 'تاجر', recruitedByEmployeeId: 'emp1' },
      ]),
      empCommRates: repo([
        {
          employeeId: 'emp1',
          ratePercent: 10,
          effectiveFrom: new Date('2026-01-01T00:00:00+02:00'),
        },
      ]),
      empCommPayments: empty,
      orders: repo([
        mkOrder('o1', 1000, '2026-12-01T01:00:00+02:00'),
        mkOrder('o2', 500, '2026-12-31T23:30:00+02:00'),
        mkOrder('o3', 700, '2027-01-01T00:30:00+02:00'),
      ]),
      bookings: empty,
      // Money-adv2: orphan bookings (vendorId=null) resolve via
      // their resource's vendor — the report now reads resources.
      resources: empty,
      refunds: qbRepo([]),
      ds: {
        query: jest.fn(() => Promise.resolve([])),
        getRepository: () => ({ find: () => Promise.resolve([]) }),
      },
    });
    const rep = await svc.employeeCommissionsReport(owner, {
      from: '2026-12-01',
      to: '2026-12-31',
    });
    expect(rep.totals.executedTotal).toBe(1500);
    expect(rep.totals.commission).toBe(150);
  });
});
